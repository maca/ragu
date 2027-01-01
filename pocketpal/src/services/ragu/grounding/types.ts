export type RaguDocumentKind = 'document' | 'attachment' | 'mail';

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

export interface RaguGroundedPrompt {
  text: string;
  sources: RaguSource[];
  excerptCharacters: number;
}

export interface GroundingOptions {
  maxSources?: number;
  maxExcerptCharacters?: number;
  maxPromptTokens?: number;
  maxPromptCharacters?: number;
}
