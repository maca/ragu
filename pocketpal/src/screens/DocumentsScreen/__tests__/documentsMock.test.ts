import {
  FIXTURE_INDEX_STATUS,
  FIXTURE_METADATA,
  PROGRESS_STAGES,
  createMockDocumentsService,
  fixtureAnswerFor,
  fixtureSourcesFor,
} from '../mocks/documentsMock';
import type {RaguProgress} from '../types';

describe('documents mock service', () => {
  it('exposes fixture index metadata', () => {
    expect(FIXTURE_INDEX_STATUS).toMatchObject({
      state: 'ready',
      metadata: FIXTURE_METADATA,
      fileName: 'ragu-fixture.db',
    });
    expect(FIXTURE_METADATA).toEqual({
      embedder: 'Qwen3-VL-Embedding-8B-8bit-mlx',
      layout: 'android-1',
      vectorDimensions: 4096,
      documents: 4,
      pages: 5,
    });
  });

  it('retrieves the Spanish tax pages deterministically', () => {
    const {answer, sources} = fixtureAnswerFor(
      '¿Cuál es el resultado de mi declaración de la renta de 2024?',
    );
    expect(answer).toContain('1.234,56 EUR');
    expect(sources.map(source => source.path)).toEqual([
      '/fixture/documents/Impuestos/Renta-2024.pdf',
      '/fixture/documents/Impuestos/Renta-2024.pdf',
    ]);
    expect(sources.map(source => source.page)).toEqual([1, 2]);
    expect(sources[0].score).toBeCloseTo(1, 5);
    expect(sources[1].score).toBeCloseTo(0.998618, 5);
  });

  it('retrieves the German lease page', () => {
    const {answer, sources} = fixtureAnswerFor(
      'Welche Kaution steht im Mietvertrag?',
    );
    expect(answer).toContain('1.500,00 EUR');
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      path: '/fixture/documents/Wohnung/Mietvertrag.pdf',
      kind: 'document',
      page: 1,
      route: 'scan',
    });
  });

  it('retrieves the English mail invoice with mail metadata', () => {
    const {answer, sources} = fixtureAnswerFor(
      'What is the total due on the consulting invoice?',
    );
    expect(answer).toContain('EUR 240.00');
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      path: '/fixture/Mail/invoice.eml',
      kind: 'mail',
      page: 1,
      route: 'mail',
      mail: {
        subject: 'Consulting invoice',
        from: 'billing@example.test',
        date: '2026-01-04T10:00:00+00:00',
        thread: 'thread-invoice',
      },
    });
  });

  it('falls back to the unrelated fixture page for unknown questions', () => {
    const sources = fixtureSourcesFor('What is the weather tomorrow?');
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      path: '/fixture/documents/Other/Notes.pdf',
      page: 1,
    });
  });

  it('reports all progress stages in order and records requests', async () => {
    const service = createMockDocumentsService();
    const seen: RaguProgress['stage'][] = [];
    const result = await service.ask(
      'Welche Kaution steht im Mietvertrag?',
      progress => {
        seen.push(progress.stage);
      },
    );

    expect(seen).toEqual([...PROGRESS_STAGES]);
    expect(service.requests).toHaveLength(1);
    expect(service.requests[0].question).toBe(
      'Welche Kaution steht im Mietvertrag?',
    );
    expect(result.sources[0].path).toBe(
      '/fixture/documents/Wohnung/Mietvertrag.pdf',
    );
  });

  it('can fail deterministically at a chosen stage', async () => {
    const service = createMockDocumentsService({
      failAt: 'retrieving',
      failWith: new Error('search failed'),
    });
    const seen: RaguProgress['stage'][] = [];

    await expect(
      service.ask('question', progress => {
        seen.push(progress.stage);
      }),
    ).rejects.toThrow('search failed');
    expect(seen).toEqual(['loading-embedder', 'embedding']);
  });
});
