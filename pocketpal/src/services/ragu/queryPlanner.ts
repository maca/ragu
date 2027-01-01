import type {Model} from '../../utils/types';
import type {RaguSource} from '../../screens/DocumentsScreen/types';
import {toApiCompletionParams} from '../../utils/completionTypes';
import {modelStore} from '../../store/ModelStore';

export interface RaguQueryPlan {
  scope: 'balanced' | 'document' | 'mail';
  keywords?: string;
}

const PLANNER_INSTRUCTION = `Rewrite the question for a local personal-document search engine. Do not answer it and do not invent facts.
Return only JSON: {"scope":"document","keywords":"search expression"}. Replace document with mail or balanced when appropriate.
Use document when an official filed document is the best authority, mail for email or its attachments, and balanced otherwise.
Correct obvious spelling mistakes. Use one to four informative words and, when useful, one quoted field label likely to be printed in the document. Keep keywords in the question's language. For identity documents consider the issuing country's terminology, such as "fecha de caducidad", "date of expiry", or "gültig bis".
The keyword expression is ANDed, so use OR between alternatives. Every OR alternative must include the central document or entity noun; never return a field label by itself.`;

export function parseRaguQueryPlan(text: string): RaguQueryPlan | undefined {
  const cleaned = text
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/```(?:json)?/g, '')
    .trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) {
    return undefined;
  }
  try {
    const value = JSON.parse(match[0]) as {
      scope?: unknown;
      keywords?: unknown;
    };
    const scope =
      value.scope === 'document' || value.scope === 'documents'
        ? 'document'
        : value.scope === 'mail'
          ? 'mail'
          : value.scope === 'balanced' || value.scope === 'all'
            ? 'balanced'
            : undefined;
    if (!scope) {
      return undefined;
    }
    const keywords =
      typeof value.keywords === 'string'
        ? value.keywords
            .replace(/[\r\n]+/g, ' ')
            .trim()
            .slice(0, 180)
        : '';
    return {scope, ...(keywords ? {keywords} : {})};
  } catch {
    return undefined;
  }
}

export function mergeRetrievalSources(
  keywordSources: readonly RaguSource[],
  semanticSources: readonly RaguSource[],
): RaguSource[] {
  const merged: RaguSource[] = [];
  const seen = new Set<string>();
  for (const source of [...keywordSources.slice(0, 4), ...semanticSources]) {
    const key = `${source.hash}\0${source.page}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(source);
    }
  }
  return merged;
}

export async function planRaguRetrieval(
  question: string,
  model: Model,
): Promise<RaguQueryPlan | undefined> {
  if (!modelStore.context) {
    return undefined;
  }
  const lease = modelStore.tryAcquireGeneration();
  if (!lease) {
    return undefined;
  }
  try {
    const result = await lease.engine.completion(
      toApiCompletionParams({
        ...model.completionSettings,
        messages: [
          {role: 'system', content: PLANNER_INSTRUCTION},
          {role: 'user', content: question},
        ],
        stop: model.stopWords,
        n_predict: 96,
        temperature: 0,
        enable_thinking: false,
        reasoning_format: 'auto',
      }),
    );
    return parseRaguQueryPlan(result.content || result.text);
  } catch (error) {
    console.warn('[Ragu] query planning failed; using original question', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  } finally {
    lease.end();
  }
}
