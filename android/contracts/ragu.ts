export type RaguScope = 'all' | 'balanced' | 'document' | 'mail';
export type RaguDocumentKind = 'document' | 'attachment' | 'mail';

export interface RaguIndexMetadata {
  embedder: string;
  layout: 'android-1';
  vectorDimensions: 4096;
  documents: number;
  pages: number;
}

export interface RaguMail {
  subject?: string;
  from?: string;
  date?: string;
  thread?: string;
}

export interface RaguSource {
  hash: string;
  path: string;
  kind: RaguDocumentKind;
  page: number;
  score: number;
  route: string;
  text: string;
  mail?: RaguMail;
}

export interface RaguRetrieval {
  question: string;
  sources: RaguSource[];
}

export interface RaguSearchOptions {
  scope?: RaguScope;
  documents?: number;
  pages?: number;
}

export interface RaguIndex {
  metadata(): Promise<RaguIndexMetadata>;
  search(
    vector: Float32Array,
    options?: RaguSearchOptions,
  ): Promise<RaguSource[]>;
  find(query: string, limit?: number): Promise<RaguSource[]>;
  close(): Promise<void>;
}

export interface RaguEmbedder {
  readonly dimensions: 4096;
  embed(question: string): Promise<Float32Array>;
  release(): Promise<void>;
}

export interface RaguGroundedPrompt {
  text: string;
  sources: RaguSource[];
  excerptCharacters: number;
}

export type RaguProgress =
  | {stage: 'loading-embedder'}
  | {stage: 'embedding'}
  | {stage: 'retrieving'}
  | {stage: 'loading-chat'}
  | {stage: 'answering'};

export interface RaguDocumentsService {
  ask(
    question: string,
    onProgress?: (progress: RaguProgress) => void,
  ): Promise<{answer: string; sources: RaguSource[]}>;
}
