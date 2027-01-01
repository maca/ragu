import {
  DEFAULT_CHAT_MODELS,
  DEFAULT_EMBEDDING_MODELS,
  PROGRESS_STAGES,
} from '../constants';
import type {
  RaguDocumentsService,
  RaguIndexMetadata,
  RaguIndexStatus,
  RaguModelOption,
  RaguProgress,
  RaguSource,
} from '../types';

export {PROGRESS_STAGES};

export const FIXTURE_METADATA: RaguIndexMetadata = {
  embedder: 'Qwen3-VL-Embedding-8B-8bit-mlx',
  layout: 'android-1',
  vectorDimensions: 4096,
  documents: 4,
  pages: 5,
};

export const FIXTURE_INDEX_STATUS: RaguIndexStatus = {
  state: 'ready',
  metadata: FIXTURE_METADATA,
  fileName: 'ragu-fixture.db',
};

export const FIXTURE_EMBEDDING_MODELS: RaguModelOption[] =
  DEFAULT_EMBEDDING_MODELS;

export const FIXTURE_CHAT_MODELS: RaguModelOption[] = DEFAULT_CHAT_MODELS;

const FIXTURE_VECTORS: Record<string, Record<number, number>> = {
  tax: {0: 1},
  'tax-second': {0: 0.95, 3: 0.05},
  lease: {1: 1},
  invoice: {2: 1},
  other: {3: 1},
};

interface FixtureQuery {
  id: string;
  question: string;
  vector: string;
}

const FIXTURE_QUERIES: FixtureQuery[] = [
  {
    id: 'es-tax',
    question: '¿Cuál es el resultado de mi declaración de la renta de 2024?',
    vector: 'tax',
  },
  {
    id: 'de-lease',
    question: 'Welche Kaution steht im Mietvertrag?',
    vector: 'lease',
  },
  {
    id: 'en-invoice',
    question: 'What is the total due on the consulting invoice?',
    vector: 'invoice',
  },
];

interface FixturePage {
  hash: string;
  path: string;
  kind: RaguSource['kind'];
  page: number;
  route: string;
  text: string;
  vector: string;
  mail?: RaguSource['mail'];
}

const FIXTURE_PAGES: FixturePage[] = [
  {
    hash: '9314fe80449ba6d48b15ef76e5e1c69ba21cc4f22a390556c68e1b6aa9c70691',
    path: '/fixture/documents/Impuestos/Renta-2024.pdf',
    kind: 'document',
    page: 1,
    route: 'scan',
    text: 'Impuesto sobre la Renta de las Personas Físicas. Ejercicio 2024. Liquidación provisional.',
    vector: 'tax',
  },
  {
    hash: '9314fe80449ba6d48b15ef76e5e1c69ba21cc4f22a390556c68e1b6aa9c70691',
    path: '/fixture/documents/Impuestos/Renta-2024.pdf',
    kind: 'document',
    page: 2,
    route: 'scan',
    text: 'Resultado de la declaración: 1.234,56 EUR. Domiciliación bancaria.',
    vector: 'tax-second',
  },
  {
    hash: '25e02cfd2d3a7101fc12201c1519835742f19850d04f28243b452e599d5add8a',
    path: '/fixture/documents/Wohnung/Mietvertrag.pdf',
    kind: 'document',
    page: 1,
    route: 'scan',
    text: 'Mietvertrag für die Wohnung Musterstraße 8. Kaution: 1.500,00 EUR.',
    vector: 'lease',
  },
  {
    hash: 'b5ec0c9ccaaad7768ea9def82a47770849fcbb76cfed362f418f73746b07599f',
    path: '/fixture/Mail/invoice.eml',
    kind: 'mail',
    page: 1,
    route: 'mail',
    text: 'Invoice INV-2026-042 for consulting services. Total due: EUR 240.00.',
    vector: 'invoice',
    mail: {
      subject: 'Consulting invoice',
      from: 'billing@example.test',
      date: '2026-01-04T10:00:00+00:00',
      thread: 'thread-invoice',
    },
  },
  {
    hash: '1c55d9b826e8dfa994370e306ae8dc2e849f3e003381dc848a0b95f782c0c0e3',
    path: '/fixture/documents/Other/Notes.pdf',
    kind: 'document',
    page: 1,
    route: 'scan',
    text: 'A completely unrelated page about bicycle maintenance.',
    vector: 'other',
  },
];

const FIXTURE_ANSWERS: Record<string, string> = {
  'es-tax':
    'El resultado de la declaración de la renta de 2024 es 1.234,56 EUR (Renta-2024.pdf, page 2).',
  'de-lease':
    'Im Mietvertrag steht eine Kaution von 1.500,00 EUR (Mietvertrag.pdf, page 1).',
  'en-invoice':
    'The consulting invoice INV-2026-042 has a total due of EUR 240.00 (invoice.eml, page 1).',
  other:
    'The fixture index has no matching page for that question; it returned the unrelated sample page.',
};

function cosine(
  left: Record<number, number>,
  right: Record<number, number>,
): number {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  Object.values(left).forEach(value => {
    leftNorm += value * value;
  });
  Object.values(right).forEach(value => {
    rightNorm += value * value;
  });
  Object.keys(left).forEach(index => {
    const key = Number(index);
    const other = right[key];
    if (other !== undefined) {
      dot += left[key] * other;
    }
  });
  if (leftNorm === 0 || rightNorm === 0) {
    return 0;
  }
  return dot / Math.sqrt(leftNorm * rightNorm);
}

function queryIdFor(question: string): string {
  const normalized = question.trim().toLowerCase();
  const fixture = FIXTURE_QUERIES.find(
    query => query.question.toLowerCase() === normalized,
  );
  if (fixture) {
    return fixture.id;
  }
  if (/(renta|declaraci[oó]n|impuesto|tax)/.test(normalized)) {
    return 'es-tax';
  }
  if (/(mietvertrag|kaution|wohnung|lease)/.test(normalized)) {
    return 'de-lease';
  }
  if (/(invoice|rechnung|factura|consulting|total due)/.test(normalized)) {
    return 'en-invoice';
  }
  return 'other';
}

function queryVectorFor(queryId: string): Record<number, number> {
  switch (queryId) {
    case 'es-tax':
      return FIXTURE_VECTORS.tax;
    case 'de-lease':
      return FIXTURE_VECTORS.lease;
    case 'en-invoice':
      return FIXTURE_VECTORS.invoice;
    default:
      return FIXTURE_VECTORS.other;
  }
}

export function fixtureSourcesFor(question: string): RaguSource[] {
  const queryVector = queryVectorFor(queryIdFor(question));
  return FIXTURE_PAGES.map(page => {
    const score = cosine(queryVector, FIXTURE_VECTORS[page.vector]);
    return {
      hash: page.hash,
      path: page.path,
      kind: page.kind,
      page: page.page,
      score: Number(score.toFixed(6)),
      route: page.route,
      text: page.text,
      ...(page.mail ? {mail: {...page.mail}} : {}),
    };
  })
    .filter(source => source.score > 0.2)
    .sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }
      const pathOrder = left.path.localeCompare(right.path);
      return pathOrder !== 0 ? pathOrder : left.page - right.page;
    });
}

export function fixtureAnswerFor(question: string): {
  answer: string;
  sources: RaguSource[];
} {
  const queryId = queryIdFor(question);
  return {
    answer: FIXTURE_ANSWERS[queryId] ?? FIXTURE_ANSWERS.other,
    sources: fixtureSourcesFor(question),
  };
}

export interface MockDocumentsServiceOptions {
  stages?: readonly RaguProgress['stage'][];
  failAt?: RaguProgress['stage'];
  failWith?: Error;
}

export interface MockDocumentsService extends RaguDocumentsService {
  readonly requests: Array<{question: string; progress: RaguProgress[]}>;
}

export function createMockDocumentsService(
  options: MockDocumentsServiceOptions = {},
): MockDocumentsService {
  const requests: Array<{question: string; progress: RaguProgress[]}> = [];
  const stages = options.stages ?? PROGRESS_STAGES;
  return {
    requests,
    async ask(question, onProgress) {
      const record = {question, progress: [] as RaguProgress[]};
      requests.push(record);
      for (const stage of stages) {
        if (options.failAt === stage) {
          throw options.failWith ?? new Error(`Mock failure at ${stage}`);
        }
        const progress: RaguProgress = {stage};
        record.progress.push(progress);
        onProgress?.(progress);
        await Promise.resolve();
      }
      return fixtureAnswerFor(question);
    },
  };
}
