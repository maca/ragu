import {
  RaguDocumentsServiceImpl,
  type RaguServiceDependencies,
} from '../service';
import type {Model} from '../../../utils/types';
import type {RaguSource} from '../../../screens/DocumentsScreen/types';

jest.mock('../../../store/ModelStore', () => ({
  modelStore: {
    isGenerationBusy: false,
    isContextLoading: false,
    context: undefined,
    activeContextSettings: undefined,
    contextInitParams: {n_ctx: 2048},
    disableAutoRelease: jest.fn(),
    enableAutoRelease: jest.fn(),
  },
}));

const source: RaguSource = {
  hash: 'hash',
  path: '/fixture/Renta.pdf',
  kind: 'document',
  page: 2,
  score: 0.99,
  route: 'L',
  text: 'Resultado: 1.234,56 EUR.',
};
const model = {completionSettings: {}, stopWords: []} as unknown as Model;
const calls: string[] = [];
const dependencies: RaguServiceDependencies = {
  modelPath: async () => '/models/embed.gguf',
  releaseChat: async () => {
    calls.push('release-chat');
  },
  loadEmbedder: async () => {
    calls.push('load-embedder');
    return {
      embed: async () => {
        calls.push('embed');
        return new Float32Array(4096);
      },
      release: async () => {
        calls.push('release-embedder');
      },
    } as any;
  },
  search: async () => {
    calls.push('search');
    return [source];
  },
  loadChat: async () => {
    calls.push('load-chat');
  },
  answer: async () => {
    calls.push('answer');
    return '1.234,56 EUR [1]';
  },
};

describe('RaguDocumentsServiceImpl', () => {
  it('releases the embedder before retrieval and answers with exact sources', async () => {
    calls.length = 0;
    const service = new RaguDocumentsServiceImpl(
      () => ({embeddingModel: model, chatModel: model}),
      dependencies,
    );
    const stages: string[] = [];
    const result = await service.ask('Resultado?', ({stage}) =>
      stages.push(stage),
    );

    expect(calls).toEqual([
      'release-chat',
      'load-embedder',
      'embed',
      'release-embedder',
      'search',
      'load-chat',
      'answer',
    ]);
    expect(stages).toEqual([
      'loading-embedder',
      'embedding',
      'retrieving',
      'loading-chat',
      'answering',
    ]);
    expect(result).toEqual({answer: '1.234,56 EUR [1]', sources: [source]});
  });

  it('plans before releasing chat and merges keyword and vector evidence', async () => {
    calls.length = 0;
    const keywordSource = {
      ...source,
      hash: 'keyword',
      page: 1,
      text: 'Fecha de caducidad: 06 08 2035.',
    };
    const planned = {
      ...dependencies,
      plan: async () => {
        calls.push('plan');
        return {scope: 'document' as const, keywords: 'pasaporte caducidad'};
      },
      search: async (_vector, plan) => {
        calls.push(`search-${plan?.scope}`);
        return [source];
      },
      find: async () => {
        calls.push('find');
        return [
          {...keywordSource, hash: 'mail-copy', kind: 'mail' as const},
          keywordSource,
        ];
      },
    };
    const service = new RaguDocumentsServiceImpl(
      () => ({embeddingModel: model, chatModel: model}),
      planned,
    );
    const result = await service.ask('Cuando expira mi pasaporto?');
    expect(calls).toEqual([
      'plan',
      'release-chat',
      'load-embedder',
      'embed',
      'release-embedder',
      'search-document',
      'find',
      'load-chat',
      'answer',
    ]);
    expect(result.sources.map(item => item.hash)).toEqual(['keyword', 'hash']);
  });

  it('releases the embedder when embedding fails', async () => {
    calls.length = 0;
    const failing = {
      ...dependencies,
      loadEmbedder: async () =>
        ({
          embed: async () => {
            throw new Error('bad model');
          },
          release: async () => {
            calls.push('release-embedder');
          },
        }) as any,
    };
    const service = new RaguDocumentsServiceImpl(
      () => ({embeddingModel: model, chatModel: model}),
      failing,
    );
    await expect(service.ask('question')).rejects.toThrow('bad model');
    expect(calls).toEqual(['release-chat', 'release-embedder']);
  });
});
