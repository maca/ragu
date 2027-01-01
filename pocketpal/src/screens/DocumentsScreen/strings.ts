import type {RaguDocumentKind, RaguProgress} from './types';

export const strings = {
  title: 'Documents',
  subtitle: 'Ask questions about your indexed documents and mail.',
  index: {
    title: 'Document index',
    missing: 'No document index imported.',
    importing: 'Importing index…',
    ready: 'Ready',
    error: 'Index import failed.',
    import: 'Import index',
    importingAction: 'Importing…',
    replace: 'Replace index',
    retry: 'Retry import',
    documents: (count: number) => `${count} documents`,
    pages: (count: number) => `${count} pages`,
    dimensions: (count: number) => `${count} dimensions`,
  },
  models: {
    title: 'Models',
    embedding: 'Embedding model',
    chat: 'Chat model',
    choose: 'Choose',
  },
  question: {
    label: 'Question',
    placeholder: 'Ask a question about your documents',
    ask: 'Ask',
    asking: 'Searching…',
  },
  progress: {
    starting: 'Starting…',
    stages: {
      'loading-embedder': 'Loading embedding model…',
      embedding: 'Embedding question…',
      retrieving: 'Retrieving sources…',
      'loading-chat': 'Loading chat model…',
      answering: 'Writing answer…',
    } satisfies Record<RaguProgress['stage'], string>,
  },
  answer: {
    title: 'Answer',
    empty: 'Answers cite the indexed pages they came from.',
    sources: (count: number) => `Sources (${count})`,
    noSources: 'No sources were cited.',
  },
  sources: {
    document: 'Document',
    attachment: 'Attachment',
    mail: 'Mail',
    page: (page: number) => `Page ${page}`,
    score: (score: number) => `Score ${score.toFixed(3)}`,
    show: 'Show details',
    hide: 'Hide details',
    from: (value: string) => `From: ${value}`,
    date: (value: string) => `Date: ${value}`,
    thread: (value: string) => `Thread: ${value}`,
    route: (value: string) => `Route: ${value}`,
  },
  errors: {
    ask: 'Could not answer the question.',
    unknown: 'Something went wrong.',
  },
} as const;

export const kindLabel = (kind: RaguDocumentKind): string =>
  strings.sources[kind];
