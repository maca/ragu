import type {GenerationLease} from '../../store/generationLease';
import type {Model} from '../../utils/types';
import {toApiCompletionParams} from '../../utils/completionTypes';
import type {
  RaguDocumentsService,
  RaguProgress,
  RaguSource,
} from '../../screens/DocumentsScreen/types';
import {buildGroundedPrompt, type RaguGroundedPrompt} from './grounding';
import {RaguEmbedder} from './embedder';
import {raguNative} from './native';
import {modelStore} from '../../store/ModelStore';
import {
  mergeRetrievalSources,
  planRaguRetrieval,
  type RaguQueryPlan,
} from './queryPlanner';

const ANSWER_TOKENS = 512;
const CONTEXT_MARGIN_TOKENS = 128;
const MAX_PROMPT_TOKENS = 2048;
const MAX_PROMPT_CHARACTERS = 8192;

export interface RaguSelection {
  embeddingModel: Model;
  chatModel: Model;
}

export interface RaguServiceDependencies {
  search(vector: Float32Array, plan?: RaguQueryPlan): Promise<RaguSource[]>;
  find?(query: string): Promise<RaguSource[]>;
  plan?(question: string, model: Model): Promise<RaguQueryPlan | undefined>;
  loadEmbedder(modelPath: string): Promise<RaguEmbedder>;
  modelPath(model: Model): Promise<string>;
  releaseChat(): Promise<unknown>;
  loadChat(model: Model): Promise<unknown>;
  answer(model: Model, prompt: string): Promise<string>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function contextTokenCount(): number {
  return (
    modelStore.activeContextSettings?.n_ctx ??
    modelStore.contextInitParams.n_ctx ??
    2048
  );
}

export async function fitPromptToContext(
  question: string,
  sources: RaguSource[],
  allowedTokens: number,
): Promise<{
  prompt: RaguGroundedPrompt;
  estimatedTokens: number;
  actualTokens?: number;
  budget: number;
}> {
  let budget = Math.min(MAX_PROMPT_TOKENS, allowedTokens);
  let maxCharacters = Math.min(MAX_PROMPT_CHARACTERS, budget * 4);
  const build = (tokens: number, characters: number) =>
    buildGroundedPrompt(question, sources, {
      maxPromptTokens: tokens,
      maxPromptCharacters: characters,
    });
  let prompt = build(budget, maxCharacters);
  let actualTokens: number | undefined;
  const context = modelStore.context;
  if (!context) {
    return {prompt, estimatedTokens: budget, budget};
  }
  try {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      actualTokens = (await context.tokenize(prompt.text)).tokens.length;
      if (actualTokens <= allowedTokens) {
        break;
      }
      const factor = Math.max(0.35, (allowedTokens / actualTokens) * 0.9);
      budget = Math.max(64, Math.floor(budget * factor));
      maxCharacters = Math.max(256, Math.floor(maxCharacters * factor));
      prompt = build(budget, maxCharacters);
      actualTokens = undefined;
    }
    if (actualTokens === undefined) {
      actualTokens = (await context.tokenize(prompt.text)).tokens.length;
    }
  } catch (error) {
    console.warn('[Ragu] prompt tokenization failed; using estimate', {
      error: errorMessage(error),
    });
  }
  return {prompt, estimatedTokens: budget, actualTokens, budget};
}

async function answerWithPocketPal(
  model: Model,
  prompt: string,
): Promise<string> {
  const lease: GenerationLease | null = modelStore.tryAcquireGeneration();
  if (!lease) {
    throw new Error('PocketPal is busy with another generation');
  }
  const startedAt = Date.now();
  console.log('[Ragu] completion start', {
    model: model.name,
    promptChars: prompt.length,
    nPredict: ANSWER_TOKENS,
  });
  try {
    const result = await lease.engine.completion(
      toApiCompletionParams({
        ...model.completionSettings,
        messages: [{role: 'user', content: prompt}],
        stop: model.stopWords,
        n_predict: ANSWER_TOKENS,
        temperature: 0.1,
        enable_thinking: false,
        reasoning_format: 'auto',
      }),
    );
    if (lease.signal.aborted) {
      throw new Error('Answer generation was interrupted');
    }
    console.log('[Ragu] completion done', {
      elapsedMs: Date.now() - startedAt,
      textChars: result.text.length,
      contentChars: result.content.length,
      tokensPredicted: result.tokens_predicted,
      tokensEvaluated: result.tokens_evaluated,
      contextFull: result.context_full,
      truncated: result.truncated,
      stoppedLimit: result.stopped_limit,
    });
    if (result.context_full) {
      throw new Error(
        'The chat model ran out of context while answering. Increase its context size or lower the prompt budget.',
      );
    }
    const answer = (result.content || result.text).trim();
    if (!answer) {
      throw new Error('The chat model returned an empty answer');
    }
    return answer;
  } catch (error) {
    console.error('[Ragu] completion failed', {
      elapsedMs: Date.now() - startedAt,
      error: errorMessage(error),
    });
    throw error;
  } finally {
    lease.end();
  }
}

export const defaultRaguDependencies: RaguServiceDependencies = {
  search: (vector, plan) => raguNative.search(vector, plan?.scope),
  find: query => raguNative.find(query),
  plan: planRaguRetrieval,
  loadEmbedder: path => RaguEmbedder.load(path),
  modelPath: model => modelStore.getModelFullPath(model),
  releaseChat: () => modelStore.releaseContext(),
  loadChat: model => modelStore.selectModel(model),
  answer: answerWithPocketPal,
};

export class RaguDocumentsServiceImpl implements RaguDocumentsService {
  constructor(
    private readonly selection: () => RaguSelection,
    private readonly dependencies: RaguServiceDependencies = defaultRaguDependencies,
  ) {}

  async retrieve(
    question: string,
    onProgress?: (progress: RaguProgress) => void,
    planOverride?: RaguQueryPlan,
  ): Promise<RaguSource[]> {
    const {embeddingModel, chatModel} = this.selection();
    const startedAt = Date.now();
    let stage: RaguProgress['stage'] = 'loading-embedder';
    let embedder: RaguEmbedder | undefined;
    const report = (progress: RaguProgress) => {
      stage = progress.stage;
      onProgress?.(progress);
      console.log('[Ragu] stage', {
        stage,
        elapsedMs: Date.now() - startedAt,
      });
    };
    console.log('[Ragu] retrieve start', {
      questionChars: question.length,
      embeddingModel: embeddingModel.name,
    });
    try {
      const plan =
        planOverride ?? (await this.dependencies.plan?.(question, chatModel));
      console.log('[Ragu] query plan', {
        scope: plan?.scope ?? 'balanced',
        keywordCharacters: plan?.keywords?.length ?? 0,
      });
      report({stage: 'loading-embedder'});
      await this.dependencies.releaseChat();
      const modelPath = await this.dependencies.modelPath(embeddingModel);
      embedder = await this.dependencies.loadEmbedder(modelPath);
      console.log('[Ragu] embedder loaded', {
        elapsedMs: Date.now() - startedAt,
      });
      report({stage: 'embedding'});
      const embedStarted = Date.now();
      const vector = await embedder.embed(question);
      console.log('[Ragu] embedding done', {
        elapsedMs: Date.now() - embedStarted,
        dimensions: vector.length,
      });
      await embedder.release();
      embedder = undefined;

      report({stage: 'retrieving'});
      const searchStarted = Date.now();
      const semanticSources = await this.dependencies.search(vector, plan);
      let keywordSources: RaguSource[] = [];
      if (plan?.keywords && this.dependencies.find) {
        try {
          const matches = await this.dependencies.find(plan.keywords);
          keywordSources = matches.filter(source => {
            if (plan.scope === 'document') {
              return source.kind === 'document';
            }
            if (plan.scope === 'mail') {
              return source.kind === 'mail' || source.kind === 'attachment';
            }
            return true;
          });
        } catch (error) {
          console.warn('[Ragu] keyword search failed; using vector results', {
            error: errorMessage(error),
          });
        }
      }
      const sources = mergeRetrievalSources(keywordSources, semanticSources);
      console.log('[Ragu] retrieval done', {
        elapsedMs: Date.now() - searchStarted,
        sources: sources.length,
        semanticSources: semanticSources.length,
        keywordSources: keywordSources.length,
      });
      return sources;
    } catch (error) {
      console.error('[Ragu] retrieve failed', {
        stage,
        elapsedMs: Date.now() - startedAt,
        error: errorMessage(error),
      });
      throw error;
    } finally {
      await embedder?.release().catch(() => undefined);
    }
  }

  async ask(
    question: string,
    onProgress?: (progress: RaguProgress) => void,
  ): Promise<{answer: string; sources: RaguSource[]}> {
    if (modelStore.isGenerationBusy || modelStore.isContextLoading) {
      throw new Error(
        'Finish the current PocketPal generation before asking documents',
      );
    }
    const {embeddingModel, chatModel} = this.selection();
    const startedAt = Date.now();
    let stage: RaguProgress['stage'] = 'loading-embedder';
    const report = (progress: RaguProgress) => {
      stage = progress.stage;
      onProgress?.(progress);
      console.log('[Ragu] stage', {
        stage,
        elapsedMs: Date.now() - startedAt,
      });
    };
    console.log('[Ragu] ask start', {
      questionChars: question.length,
      embeddingModel: embeddingModel.name,
      chatModel: chatModel.name,
      nCtx: contextTokenCount(),
    });
    const releaseReason = 'ragu-ask';
    modelStore.disableAutoRelease(releaseReason);
    try {
      const sources = await this.retrieve(question, report);
      report({stage: 'loading-chat'});
      const chatStarted = Date.now();
      await this.dependencies.loadChat(chatModel);
      const nCtx = contextTokenCount();
      const allowedPromptTokens = Math.max(
        128,
        nCtx - ANSWER_TOKENS - CONTEXT_MARGIN_TOKENS,
      );
      console.log('[Ragu] chat loaded', {
        elapsedMs: Date.now() - chatStarted,
        nCtx,
        outputReserve: ANSWER_TOKENS,
        allowedPromptTokens,
      });
      const fitted = await fitPromptToContext(
        question,
        sources,
        allowedPromptTokens,
      );
      console.log('[Ragu] prompt ready', {
        promptChars: fitted.prompt.text.length,
        estimatedTokens: fitted.estimatedTokens,
        actualTokens: fitted.actualTokens,
        allowedPromptTokens,
        budget: fitted.budget,
        sources: fitted.prompt.sources.length,
      });

      report({stage: 'answering'});
      const answer = await this.dependencies.answer(
        chatModel,
        fitted.prompt.text,
      );
      console.log('[Ragu] ask complete', {
        elapsedMs: Date.now() - startedAt,
        answerChars: answer.length,
        sources: fitted.prompt.sources.length,
      });
      return {answer, sources: fitted.prompt.sources};
    } catch (error) {
      console.error('[Ragu] ask failed', {
        stage,
        elapsedMs: Date.now() - startedAt,
        error: errorMessage(error),
      });
      throw error;
    } finally {
      modelStore.enableAutoRelease(releaseReason);
    }
  }
}
