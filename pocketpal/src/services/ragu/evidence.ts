import type {GenerationLease} from '../../store/generationLease';
import type {Model} from '../../utils/types';
import {toApiCompletionParams} from '../../utils/completionTypes';
import {parseRaguQueryPlan, type RaguQueryPlan} from './queryPlanner';

export interface RaguEvidenceAssessment {
  sufficient: boolean;
  plan?: RaguQueryPlan;
}

const VALIDATOR_INSTRUCTION = `Validate whether the numbered excerpts explicitly answer the user's question. Do not answer the question.
A relative date, remaining validity period, travel rule, plan, old conversation, or fact about another entity is not the requested exact fact. Conflicting current authoritative evidence is insufficient.
Judge the best authoritative evidence, not whether every excerpt agrees. Irrelevant or old mail does not make a clear official-document field insufficient.
Return only JSON: {"sufficient":true} when the exact answer is directly supported.
Otherwise return {"sufficient":false,"scope":"document","keywords":"a better search expression"}. Replace document with mail or balanced when appropriate. When an official record is needed and only conversations were retrieved, search document rather than repeating the failed mail search.
Correct spelling and use terminology likely printed in an authoritative source. Use at most four informative search terms. Every OR alternative must include the central document or entity noun.`;

export function parseRaguEvidenceAssessment(
  text: string,
): RaguEvidenceAssessment | undefined {
  const cleaned = text
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/```(?:json)?/g, '')
    .trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) {
    return undefined;
  }
  try {
    const value = JSON.parse(match[0]) as {sufficient?: unknown};
    if (value.sufficient === true) {
      return {sufficient: true};
    }
    if (value.sufficient === false) {
      return {sufficient: false, plan: parseRaguQueryPlan(match[0])};
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function assessRaguEvidence(
  lease: GenerationLease,
  model: Model,
  groundedPrompt: string,
): Promise<RaguEvidenceAssessment | undefined> {
  try {
    const result = await lease.engine.completion(
      toApiCompletionParams({
        ...model.completionSettings,
        messages: [
          {role: 'system', content: VALIDATOR_INSTRUCTION},
          {role: 'user', content: groundedPrompt},
        ],
        stop: model.stopWords,
        n_predict: 128,
        temperature: 0,
        enable_thinking: false,
        reasoning_format: 'auto',
      }),
    );
    return parseRaguEvidenceAssessment(result.content || result.text);
  } catch (error) {
    console.warn(
      '[Ragu] evidence validation failed; keeping original sources',
      {
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return undefined;
  }
}
