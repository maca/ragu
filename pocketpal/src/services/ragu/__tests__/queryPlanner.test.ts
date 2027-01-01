import type {RaguSource} from '../../../screens/DocumentsScreen/types';
import {mergeRetrievalSources, parseRaguQueryPlan} from '../queryPlanner';

jest.mock('../../../store/ModelStore', () => ({
  modelStore: {context: undefined, tryAcquireGeneration: jest.fn()},
}));

const source = (hash: string, page = 1): RaguSource => ({
  hash,
  path: `/${hash}.pdf`,
  kind: 'document',
  page,
  score: 1,
  route: 'L',
  text: `text ${hash}`,
});

describe('Ragu query planning', () => {
  it('parses scoped keyword plans and strips model wrappers', () => {
    expect(
      parseRaguQueryPlan(
        '<think>reasoning</think>```json\n{"scope":"documents","keywords":"pasaporte \\"fecha de caducidad\\""}\n```',
      ),
    ).toEqual({
      scope: 'document',
      keywords: 'pasaporte "fecha de caducidad"',
    });
    expect(parseRaguQueryPlan('{"scope":"mail"}')).toEqual({scope: 'mail'});
    expect(parseRaguQueryPlan('{"scope":"all","keywords":"invoice"}')).toEqual({
      scope: 'balanced',
      keywords: 'invoice',
    });
  });

  it('fails open on malformed or unsafe plans', () => {
    expect(parseRaguQueryPlan('not json')).toBeUndefined();
    expect(parseRaguQueryPlan('{"scope":"everything"}')).toBeUndefined();
    expect(parseRaguQueryPlan('{}')).toBeUndefined();
  });

  it('puts a few exact matches first without duplicating semantic pages', () => {
    const merged = mergeRetrievalSources(
      [source('a'), source('b'), source('c'), source('d'), source('e')],
      [source('a'), source('f'), source('b', 2)],
    );
    expect(merged.map(item => `${item.hash}:${item.page}`)).toEqual([
      'a:1',
      'b:1',
      'c:1',
      'd:1',
      'f:1',
      'b:2',
    ]);
  });
});
