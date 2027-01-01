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

export type RaguIndexState = 'missing' | 'importing' | 'ready' | 'error';

export interface RaguIndexStatus {
  state: RaguIndexState;
  metadata?: RaguIndexMetadata;
  fileName?: string;
  message?: string;
}

export interface RaguModelOption {
  id: string;
  label: string;
  detail?: string;
  disabled?: boolean;
}

export interface DocumentsScreenProps {
  service: RaguDocumentsService;
  indexStatus?: RaguIndexStatus;
  onImportIndex?: () =>
    | Promise<RaguIndexMetadata | void>
    | RaguIndexMetadata
    | void;
  embeddingModels?: RaguModelOption[];
  chatModels?: RaguModelOption[];
  embeddingModel?: string;
  chatModel?: string;
  onEmbeddingModelChange?: (id: string) => void;
  onChatModelChange?: (id: string) => void;
}
