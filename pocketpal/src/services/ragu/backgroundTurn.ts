import {toJS} from 'mobx';
import {AppState} from 'react-native';
import type {JinjaFormattedChatResult} from 'llama.rn';

import {chatSessionStore} from '../../store/ChatSessionStore';
import {modelStore} from '../../store/ModelStore';
import {palStore} from '../../store/PalStore';
import {raguStore} from '../../store/RaguStore';
import {serverStore} from '../../store/ServerStore';
import {uiStore} from '../../store/UIStore';
import type {
  RaguProgress,
  RaguSource,
} from '../../screens/DocumentsScreen/types';
import type {User} from '../../utils/types';
import {MessageType, ModelOrigin, type AgentToolCall} from '../../utils/types';
import {
  assistant as defaultAssistant,
  convertToChatMessages,
  removeThinkingParts,
  user as defaultUser,
} from '../../utils/chat';
import type {PersistedTurnTimings} from '../../utils/completionTypes';
import {
  toApiCompletionParams,
  type ApiCompletionParams,
  type CompletionParams,
  type CompletionResult,
  type CompletionResultSnapshot,
} from '../../utils/completionTypes';
import {
  clampEffort,
  resolveReasoningCapability,
} from '../../utils/reasoningCapability';
import {
  assembleMessages,
  resolveSystemMessages,
} from '../../utils/systemPromptResolver';
import {acquireKeepAwake} from '../../utils/keepAwake';
import {
  agentStateReducer,
  createTriggerMarkerCache,
  DEFAULT_MAX_TURNS,
  initialAgentUiState,
  runAgent,
  type AgentEvent,
  type AgentUiState,
  type TokenDelta,
} from '../agent';
import {
  collectSystemPromptFragments,
  seedReadUrlAllowlist,
  talentRegistry,
} from '../talents';
import type {ToolDefinition} from '../talents/types';
import {fitPromptToContext} from './service';
import {assessRaguEvidence} from './evidence';
import type {RaguQueryPlan} from './queryPlanner';

export class RaguBackgroundCancelledError extends Error {
  constructor() {
    super('Document answer cancelled');
    this.name = 'RaguBackgroundCancelledError';
  }
}

export interface RaguBackgroundTurnHooks {
  onSession(sessionId: string, userMessageId: string): void | Promise<void>;
  onStage(stage: RaguProgress['stage']): void;
  onTurnCreated(turnId: string, sources: RaguSource[]): void;
  onAnswer?(answer: string): void;
}

export interface RaguBackgroundTurnParams {
  jobId: string;
  question: string;
  imageUris?: string[];
  spoken?: boolean;
  conversationId?: string;
  user?: User;
  assistant?: User;
  signal: AbortSignal;
  hooks: RaguBackgroundTurnHooks;
}

export interface RaguBackgroundTurnResult {
  status: 'completed' | 'failed' | 'cancelled';
  sessionId: string | null;
  userMessageId?: string;
  assistantMessageId?: string;
  answer?: string;
  sources?: RaguSource[];
  error?: string;
  errorRecorded?: boolean;
}

const RAG_INSTRUCTION =
  'Answer concisely in 2–4 sentences unless the user asks for more detail. Keep the citation markers [n] for every factual claim. Always use the question language, including when evidence is insufficient.';
const ANSWER_TOKENS_CONTEXT_MARGIN = 512 + 128;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

function checkAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new RaguBackgroundCancelledError();
  }
}

function backgroundCopy() {
  const copy = (uiStore.l10n as any).chat?.raguBackground;
  return {
    completionFailed: uiStore.l10n.chat.completionFailed,
    modelNotLoaded: uiStore.l10n.chat.modelNotLoaded,
    stopped: copy?.stopped ?? 'Document answer stopped.',
  };
}

function activePalForSession(sessionId: string) {
  const session = chatSessionStore.sessions.find(s => s.id === sessionId);
  return session?.activePalId
    ? (palStore.pals.find(p => p.id === session.activePalId) ?? null)
    : null;
}

async function addSystemMessage(
  sessionId: string,
  text: string,
  assistant: User,
): Promise<void> {
  const message: MessageType.Text = {
    author: assistant,
    createdAt: Date.now(),
    id: '',
    text,
    type: 'text',
    metadata: {system: true},
  };
  await chatSessionStore.addMessageToSession(sessionId, message);
}

function deriveSnapshotFromResult(
  result: CompletionResult,
  isRemote: boolean,
): CompletionResultSnapshot {
  const used =
    result.tokens_evaluated === undefined
      ? undefined
      : result.tokens_evaluated + (result.tokens_predicted ?? 0);
  const finishReason =
    isRemote && result.stopped_limit === 1 ? 'length' : undefined;
  const contextFull =
    result.context_full === true ||
    result.truncated === true ||
    finishReason === 'length';
  return {
    content: result.content,
    reasoning_content: result.reasoning_content,
    used,
    contextFull,
    tokensPredicted: result.tokens_predicted,
    finishReason,
    isRemote,
  };
}

interface PreparedCompletion {
  cleanCompletionParams: ApiCompletionParams;
  messageInfo: {
    createdAt: number;
    id: string;
    sessionId: string;
  };
  hasImages: boolean;
  isMultimodalEnabled: boolean;
}

async function prepareRagCompletion(options: {
  sessionId: string;
  question: string;
  imageUris: string[];
  historyMessages: MessageType.Any[];
  systemMessages: Array<{role: 'system'; content: string}>;
  spoken: boolean;
  raguSources: RaguSource[];
  assistant: User;
  contextId: string;
  conversationId: string;
  palTalents: string[];
  palId?: string;
}): Promise<PreparedCompletion> {
  const {
    sessionId,
    question,
    imageUris,
    historyMessages,
    systemMessages,
    spoken,
    raguSources,
    assistant,
    contextId,
    conversationId,
    palTalents,
    palId,
  } = options;
  const sessionCompletionSettings =
    await chatSessionStore.resolveCompletionSettings(sessionId, palId);
  const stopWords = toJS(modelStore.activeModel?.stopWords);
  const hasImages = imageUris.length > 0;
  const isMultimodalEnabled = modelStore.activeModelCaps.visionActive;

  let userMessageContent: any;
  if (hasImages && isMultimodalEnabled) {
    userMessageContent = [
      {type: 'text', text: question},
      ...imageUris.map(path => ({
        type: 'image_url',
        image_url: {url: path},
      })),
    ];
  } else {
    userMessageContent = question;
  }

  let chatMessages = convertToChatMessages(
    historyMessages.filter(msg => msg.type !== 'image'),
    isMultimodalEnabled,
  );
  const includeThinkingInContext =
    (sessionCompletionSettings as CompletionParams)
      ?.include_thinking_in_context !== false;
  if (!includeThinkingInContext) {
    chatMessages = chatMessages.map(msg => {
      if (msg.role === 'assistant' && typeof msg.content === 'string') {
        return {...msg, content: removeThinkingParts(msg.content)};
      }
      return msg;
    });
  }

  const sessionToolNames = (
    (sessionCompletionSettings?.tools as ToolDefinition[] | undefined) ?? []
  ).map(tool => tool.function?.name ?? '');
  const systemPromptFragments = collectSystemPromptFragments(
    sessionToolNames.length > 0 ? sessionToolNames : palTalents,
    {
      now: new Date(),
      maxToolTurns: DEFAULT_MAX_TURNS,
    },
  );
  const messages = assembleMessages(systemMessages, systemPromptFragments, [
    ...chatMessages,
    {role: 'user', content: userMessageContent},
  ]);
  seedReadUrlAllowlist(messages, historyMessages);

  const completionParamsWithAppProps = {
    ...sessionCompletionSettings,
    ...(spoken ? {enable_thinking: false, reasoning: {enabled: false}} : {}),
    messages,
    stop: stopWords,
  };
  const cleanCompletionParams = toApiCompletionParams(
    completionParamsWithAppProps as CompletionParams,
  );

  const reasoningCapability = resolveReasoningCapability(
    modelStore.activeModel,
    serverStore.remoteReasoning,
  );
  const isReasoningCapable = reasoningCapability.isReasoning !== 'no';
  cleanCompletionParams.reasoning_format = 'auto';
  if (isReasoningCapable && !cleanCompletionParams.enable_thinking) {
    cleanCompletionParams.chat_template_kwargs = {
      ...cleanCompletionParams.chat_template_kwargs,
      enable_thinking: false,
    };
  }
  if (cleanCompletionParams.reasoning) {
    cleanCompletionParams.reasoning = {
      ...cleanCompletionParams.reasoning,
      effort: clampEffort(
        cleanCompletionParams.reasoning.effort,
        reasoningCapability.effortValues,
      ),
    };
  }
  const reasoningEffort = cleanCompletionParams.reasoning?.effort;
  if (reasoningEffort) {
    cleanCompletionParams.chat_template_kwargs = {
      ...cleanCompletionParams.chat_template_kwargs,
      reasoning_effort: reasoningEffort,
    };
  }

  const createdAt = Date.now();
  const emptyTurn: MessageType.AssistantTurn = {
    author: assistant,
    createdAt,
    id: '',
    type: 'assistant_turn',
    steps: [],
    metadata: {
      contextId,
      conversationId,
      multimodal: hasImages,
      ...(spoken ? {spoken: true} : {}),
      ...(raguSources.length
        ? {
            raguSources: raguSources.map((source, index) => ({
              citation: index + 1,
              hash: source.hash,
              path: source.path,
              kind: source.kind,
              page: source.page,
              score: source.score,
              mail: source.mail,
              snippet: source.text.slice(0, 400),
            })),
          }
        : {}),
    },
  };

  await chatSessionStore.addMessageToSession(sessionId, emptyTurn);

  return {
    cleanCompletionParams,
    messageInfo: {
      createdAt,
      id: emptyTurn.id,
      sessionId,
    },
    hasImages,
    isMultimodalEnabled,
  };
}

/**
 * Waits a macrotask when the app is in the foreground so touches (notably
 * Stop) can be dispatched during a long stream. When the app is backgrounded
 * JS timers are unreliable, so the loop continues without yielding.
 */
function yieldIfForeground(signal: AbortSignal): Promise<void> {
  if (AppState.currentState !== 'active') {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, 0);
    signal.addEventListener('abort', done);
  });
}

function turnHasContent(sessionId: string, messageId: string): boolean {
  const session = chatSessionStore.sessions.find(s => s.id === sessionId);
  const message = session?.messages.find(msg => msg.id === messageId);
  if (message?.type !== 'assistant_turn') {
    return false;
  }
  return (message.steps ?? []).some(step => (step.content?.length ?? 0) > 0);
}

async function fillMissingAnswer(
  sessionId: string,
  messageId: string,
  finalText: string,
): Promise<void> {
  const session = chatSessionStore.sessions.find(s => s.id === sessionId);
  const message = session?.messages.find(msg => msg.id === messageId);
  if (message?.type !== 'assistant_turn' || !finalText.trim()) {
    return;
  }
  const turn = message as MessageType.AssistantTurn;
  if ((turn.steps ?? []).some(step => (step.content?.length ?? 0) > 0)) {
    return;
  }
  const steps = [...(turn.steps ?? [])];
  if (steps.length === 0) {
    steps.push({content: finalText, partial: false});
  } else {
    steps[steps.length - 1] = {
      ...steps[steps.length - 1],
      content: finalText,
      partial: false,
    };
  }
  await chatSessionStore.updateMessage(messageId, sessionId, {steps});
}

export async function runRaguBackgroundTurn(
  params: RaguBackgroundTurnParams,
): Promise<RaguBackgroundTurnResult> {
  const {
    jobId,
    question,
    imageUris = [],
    spoken = false,
    signal,
    hooks,
  } = params;
  const user = params.user ?? defaultUser;
  const assistant = params.assistant ?? defaultAssistant;
  const conversationId = params.conversationId ?? makeId('conv');
  const copy = backgroundCopy();

  const chatModel = modelStore.activeModel;
  if (!chatModel || !modelStore.activeModelId) {
    return {
      status: 'failed',
      sessionId: chatSessionStore.activeSessionId,
      error: copy.modelNotLoaded,
      errorRecorded: false,
    };
  }
  if (modelStore.isGenerationBusy || modelStore.isContextLoading) {
    return {
      status: 'failed',
      sessionId: chatSessionStore.activeSessionId,
      error:
        'Finish the current PocketPal reply before asking about documents.',
      errorRecorded: false,
    };
  }

  const historyMessages = toJS(chatSessionStore.currentSessionMessages).slice(
    0,
    4,
  );
  const contextId = modelStore.contextId ?? 'ragu';
  const hasImages = imageUris.length > 0;
  const textMessage: MessageType.Text = {
    author: user,
    createdAt: Date.now(),
    id: '',
    text: question,
    type: 'text',
    imageUris: hasImages ? imageUris : undefined,
    metadata: {
      contextId,
      conversationId,
      copyable: true,
      multimodal: hasImages,
      ragu: true,
      ...(spoken ? {spoken: true} : {}),
    },
  };

  let sessionId: string | null = null;
  let userMessageId = '';
  let assistantMessageId = '';
  let sources: RaguSource[] = [];
  let lease: Awaited<ReturnType<typeof modelStore.acquireGeneration>> = null;
  const triggerCache = createTriggerMarkerCache();
  let releaseAwake: (() => void) | undefined;
  let disabledAutoRelease = false;

  const onAbort = () => {
    if (lease) {
      lease.abort();
    }
  };
  signal.addEventListener('abort', onAbort);

  try {
    await chatSessionStore.addMessageToCurrentSession(textMessage);
    sessionId = chatSessionStore.activeSessionId;
    if (!sessionId) {
      throw new Error(
        'Could not create a chat session for the document answer',
      );
    }
    userMessageId = textMessage.id;
    raguStore.promoteNewChatRag(sessionId);
    await hooks.onSession(sessionId, userMessageId);
    checkAborted(signal);

    modelStore.disableAutoRelease('ragu-chat');
    disabledAutoRelease = true;
    modelStore.setInferencing(true);
    modelStore.setIsStreaming(false);
    chatSessionStore.setIsGenerating(true);
    releaseAwake = acquireKeepAwake();

    const retrieve = async (plan?: RaguQueryPlan) => {
      hooks.onStage('loading-embedder');
      raguStore.setChatStage('loading-embedder');
      const results = await raguStore.retrieveForChat(
        question,
        progress => {
          hooks.onStage(progress.stage);
          raguStore.setChatStage(progress.stage);
        },
        plan,
      );
      checkAborted(signal);
      console.log('[Ragu background] retrieval done', {
        jobId,
        sources: results.length,
        retry: Boolean(plan),
      });
      return results;
    };
    const loadChat = async () => {
      hooks.onStage('loading-chat');
      raguStore.setChatStage('loading-chat');
      await modelStore.selectModel(chatModel);
      checkAborted(signal);
      const nextLease = await modelStore.acquireGeneration();
      if (!nextLease) {
        throw new Error(copy.modelNotLoaded);
      }
      if (signal.aborted) {
        nextLease.abort();
        throw new RaguBackgroundCancelledError();
      }
      lease = nextLease;
      return nextLease;
    };

    let retrieved = await retrieve();
    lease = await loadChat();

    hooks.onStage('answering');
    raguStore.setChatStage('answering');

    const nCtx =
      modelStore.activeContextSettings?.n_ctx ??
      modelStore.contextInitParams.n_ctx ??
      2048;
    const ragBudget = Math.max(
      256,
      Math.floor((nCtx - ANSWER_TOKENS_CONTEXT_MARGIN) * 0.6),
    );
    let fitted = await fitPromptToContext(question, retrieved, ragBudget);
    checkAborted(signal);

    if (modelStore.context) {
      const assessment = await assessRaguEvidence(
        lease,
        chatModel,
        fitted.prompt.text,
      );
      checkAborted(signal);
      if (assessment?.sufficient === false && assessment.plan) {
        const originalSources = retrieved;
        const originalPrompt = fitted;
        lease.end();
        lease = null;
        try {
          retrieved = await retrieve(assessment.plan);
          lease = await loadChat();
          fitted = await fitPromptToContext(question, retrieved, ragBudget);
        } catch (error) {
          console.warn(
            '[Ragu background] retry failed; using original sources',
            {
              jobId,
              error: errorMessage(error),
            },
          );
          retrieved = originalSources;
          fitted = originalPrompt;
          if (!lease) {
            lease = await loadChat();
          }
        }
        checkAborted(signal);
      }
    }
    sources = fitted.prompt.sources;

    const activePal = activePalForSession(sessionId);
    let systemMessages = resolveSystemMessages({
      pal: activePal,
      model: modelStore.activeModel,
    });
    systemMessages = [
      ...systemMessages,
      {role: 'system', content: `${fitted.prompt.text}\n${RAG_INSTRUCTION}`},
    ];
    const palTalents = (activePal?.pact?.talents ?? []).map(t => t.name);
    const prepared = await prepareRagCompletion({
      sessionId,
      question,
      imageUris,
      historyMessages,
      systemMessages,
      spoken,
      raguSources: sources,
      assistant,
      contextId,
      conversationId,
      palTalents,
      palId: activePal?.id,
    });
    assistantMessageId = prepared.messageInfo.id;
    hooks.onTurnCreated(assistantMessageId, sources);

    const completionStartTime = Date.now();
    let firstTokenAt: number | null = null;
    let uiState: AgentUiState = initialAgentUiState;
    let streamedContent = '';
    let streamedReasoning = '';
    let finalAnswer = '';
    let completed = false;
    let lastYieldAt = Date.now();
    const YIELD_INTERVAL_MS = 100;

    const tools =
      (prepared.cleanCompletionParams.tools as ToolDefinition[] | undefined) ??
      [];
    let triggerMarkers: string[] = [];
    const localContext = modelStore.context;
    if (localContext) {
      try {
        triggerMarkers = await triggerCache.getMarkers(
          String(localContext.id),
          tools,
          () =>
            localContext.getFormattedChat(
              prepared.cleanCompletionParams.messages ?? [],
              undefined,
              {tools: prepared.cleanCompletionParams.tools, jinja: true},
            ) as Promise<JinjaFormattedChatResult>,
        );
      } catch (error) {
        console.warn(
          '[Ragu background] trigger marker compute failed; falling back',
          error,
        );
      }
    }

    const events = runAgent({
      engine: lease.engine,
      initialParams: prepared.cleanCompletionParams,
      allowedTalentNames: palTalents,
      talentLookup: name => talentRegistry.get(name),
      triggerMarkers,
      messageId: assistantMessageId,
      signal: lease.signal,
    });

    for await (const event of events) {
      if (lease.signal.aborted && event.type === 'token') {
        continue;
      }
      const nextUiState = agentStateReducer(uiState, event);
      if (nextUiState !== uiState) {
        uiState = nextUiState;
        chatSessionStore.setAgentUiState(nextUiState);
      }
      await applyBackgroundEvent(event, {
        messageId: assistantMessageId,
        sessionId,
        completionStartTime,
        hasImages: prepared.hasImages,
        isMultimodalEnabled: prepared.isMultimodalEnabled,
        isRemote: modelStore.activeModel?.origin === ModelOrigin.REMOTE,
        getFirstTokenAt: () => firstTokenAt,
        setFirstTokenAt: value => {
          firstTokenAt = value;
        },
        onContent: delta => {
          if (delta.content) {
            streamedContent = delta.content;
          }
          if (delta.reasoningContent) {
            streamedReasoning = delta.reasoningContent;
          }
        },
      });
      if (Date.now() - lastYieldAt >= YIELD_INTERVAL_MS) {
        await yieldIfForeground(lease.signal);
        lastYieldAt = Date.now();
      }
      if (event.type === 'run_failed') {
        throw event.error;
      }
      if (event.type === 'run_finished') {
        completed = true;
        const result = event.result.finalResult;
        const text = (result.content || result.text || '').trim();
        finalAnswer = text;
        if (!text && streamedContent.trim()) {
          finalAnswer = streamedContent.trim();
        }
        if (
          finalAnswer &&
          !streamedContent.trim() &&
          !streamedReasoning.trim()
        ) {
          await fillMissingAnswer(sessionId, assistantMessageId, finalAnswer);
        }
      }
    }

    if (lease.signal.aborted || signal.aborted) {
      throw new RaguBackgroundCancelledError();
    }
    if (!completed) {
      throw new Error('The chat model returned no answer');
    }
    if (!finalAnswer) {
      finalAnswer = streamedContent.trim();
    }
    if (!finalAnswer) {
      throw new Error('The chat model returned an empty answer');
    }
    hooks.onAnswer?.(finalAnswer);
    return {
      status: 'completed',
      sessionId,
      userMessageId,
      assistantMessageId,
      answer: finalAnswer,
      sources,
    };
  } catch (error) {
    const cancelled =
      error instanceof RaguBackgroundCancelledError ||
      signal.aborted ||
      !!lease?.signal.aborted;
    if (!sessionId) {
      return {
        status: cancelled ? 'cancelled' : 'failed',
        sessionId: null,
        error: cancelled ? undefined : errorMessage(error),
        errorRecorded: false,
      };
    }
    if (assistantMessageId) {
      // Flush any pending throttled token update onto the active step before
      // deciding whether partial content is worth keeping.
      await chatSessionStore
        .finalizeActiveStep(assistantMessageId, sessionId)
        .catch(() => undefined);
      if (cancelled) {
        const hasContent = turnHasContent(sessionId, assistantMessageId);
        if (hasContent) {
          await chatSessionStore.updateMessage(assistantMessageId, sessionId, {
            metadata: {interrupted: true, copyable: true},
          });
        } else {
          await chatSessionStore.deleteMessageFromSession(
            sessionId,
            assistantMessageId,
          );
        }
        return {
          status: 'cancelled',
          sessionId,
          userMessageId,
          assistantMessageId: hasContent ? assistantMessageId : undefined,
          sources,
        };
      }
      if (turnHasContent(sessionId, assistantMessageId)) {
        const message = errorMessage(error);
        await chatSessionStore.updateMessage(assistantMessageId, sessionId, {
          metadata: {
            interrupted: true,
            copyable: true,
            completionResult: {
              contextFull: /context/i.test(message),
              isRemote: modelStore.activeModel?.origin === ModelOrigin.REMOTE,
            },
          },
        });
      } else {
        await chatSessionStore.deleteMessageFromSession(
          sessionId,
          assistantMessageId,
        );
      }
      const message = errorMessage(error);
      await addSystemMessage(
        sessionId,
        `${copy.completionFailed}${message}`,
        assistant,
      );
      return {
        status: 'failed',
        sessionId,
        userMessageId,
        assistantMessageId: undefined,
        sources,
        error: message,
        errorRecorded: true,
      };
    }
    if (cancelled) {
      return {
        status: 'cancelled',
        sessionId,
        userMessageId,
        sources,
      };
    }
    const message = errorMessage(error);
    await addSystemMessage(
      sessionId,
      `${copy.completionFailed}${message}`,
      assistant,
    );
    return {
      status: 'failed',
      sessionId,
      userMessageId,
      sources,
      error: message,
      errorRecorded: true,
    };
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (lease) {
      try {
        lease.end();
      } catch (error) {
        console.warn('[Ragu background] lease end failed', error);
      }
    }
    if (disabledAutoRelease) {
      modelStore.enableAutoRelease('ragu-chat');
    }
    raguStore.setChatStage(null);
    releaseAwake?.();
    modelStore.setInferencing(false);
    modelStore.setIsStreaming(false);
    chatSessionStore.setIsGenerating(false);
    chatSessionStore.setAgentUiState(initialAgentUiState);
    chatSessionStore.setToolCallTokenCount(0);
  }
}

async function applyBackgroundEvent(
  event: AgentEvent,
  ctx: {
    messageId: string;
    sessionId: string;
    completionStartTime: number;
    hasImages: boolean;
    isMultimodalEnabled: boolean;
    isRemote: boolean;
    getFirstTokenAt: () => number | null;
    setFirstTokenAt: (value: number | null) => void;
    onContent: (delta: TokenDelta) => void;
  },
): Promise<void> {
  switch (event.type) {
    case 'run_started':
    case 'marker_seen':
    case 'tool_call_started':
    case 'run_failed':
      return;
    case 'step_started':
      await chatSessionStore.pushAgentStep(ctx.messageId, ctx.sessionId, {
        partial: true,
      });
      return;
    case 'token': {
      const hasSignal = !!(event.delta.content || event.delta.reasoningContent);
      if (ctx.getFirstTokenAt() === null && hasSignal) {
        ctx.setFirstTokenAt(Date.now() - ctx.completionStartTime);
      }
      if (!modelStore.isStreaming) {
        modelStore.setIsStreaming(true);
      }
      ctx.onContent(event.delta);
      const partial: Partial<MessageType.AssistantTurn['steps'][number]> = {};
      if (event.delta.content) {
        partial.content = event.delta.content.replace(/^\s+/, '');
      }
      if (event.delta.reasoningContent) {
        partial.reasoningContent = event.delta.reasoningContent;
      }
      if (Object.keys(partial).length > 0) {
        chatSessionStore.updateActiveStepStreaming(
          ctx.messageId,
          ctx.sessionId,
          partial,
        );
      }
      return;
    }
    case 'tool_call_finished':
      await chatSessionStore.appendToolOutcome(
        ctx.messageId,
        ctx.sessionId,
        event.outcome,
      );
      return;
    case 'step_finished':
      if (event.toolCalls && event.toolCalls.length > 0) {
        await chatSessionStore.appendToolCall(
          ctx.messageId,
          ctx.sessionId,
          event.toolCalls as AgentToolCall[],
        );
      }
      await chatSessionStore.finalizeActiveStep(ctx.messageId, ctx.sessionId);
      return;
    case 'run_finished': {
      const finalResult = event.result.finalResult;
      const snapshot = deriveSnapshotFromResult(finalResult, ctx.isRemote);
      const draftTimings =
        finalResult.draft_tokens != null && finalResult.draft_tokens > 0
          ? {
              draft_tokens: finalResult.draft_tokens,
              draft_tokens_accepted: finalResult.draft_tokens_accepted,
            }
          : {};
      const timings: PersistedTurnTimings = {
        ...(finalResult.timings ?? {}),
        time_to_first_token_ms: ctx.getFirstTokenAt(),
        ...draftTimings,
      };
      await chatSessionStore.updateMessage(ctx.messageId, ctx.sessionId, {
        metadata: {
          timings,
          copyable: true,
          multimodal: ctx.hasImages && ctx.isMultimodalEnabled,
          completionResult: snapshot,
          ...(event.result.hitMaxTurns ? {hitMaxTurns: true} : {}),
        },
      });
      chatSessionStore.recordCompletionSnapshot(snapshot);
      return;
    }
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}
