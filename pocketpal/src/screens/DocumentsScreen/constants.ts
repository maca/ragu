import type {RaguModelOption, RaguProgress} from './types';

export const PROGRESS_STAGES = [
  'loading-embedder',
  'embedding',
  'retrieving',
  'loading-chat',
  'answering',
] as const satisfies readonly RaguProgress['stage'][];

export const DEFAULT_EMBEDDING_MODELS: RaguModelOption[] = [
  {
    id: 'qwen3-vl-embedding-8b-q4',
    label: 'Qwen3-VL-Embedding-8B (Q4)',
    detail: 'On-device · last pooling · 4096 dimensions',
  },
  {
    id: 'qwen3-vl-embedding-8b-8bit',
    label: 'Qwen3-VL-Embedding-8B (8-bit)',
    detail: 'Matches the desktop index export',
  },
];

export const DEFAULT_CHAT_MODELS: RaguModelOption[] = [
  {
    id: 'qwen2.5-3b-instruct-q4',
    label: 'Qwen2.5-3B-Instruct (Q4)',
    detail: 'Reloaded after retrieval',
  },
  {
    id: 'gemma-3-4b-it-q4',
    label: 'Gemma 3 4B IT (Q4)',
    detail: 'Reloaded after retrieval',
  },
];
