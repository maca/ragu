import {parseRaguEvidenceAssessment} from '../evidence';

jest.mock('../../../store/ModelStore', () => ({
  modelStore: {context: undefined, tryAcquireGeneration: jest.fn()},
}));

describe('Ragu evidence assessment', () => {
  it('accepts explicit sufficient evidence', () => {
    expect(parseRaguEvidenceAssessment('{"sufficient":true}')).toEqual({
      sufficient: true,
    });
  });

  it('parses one bounded replacement search plan', () => {
    expect(
      parseRaguEvidenceAssessment(
        '```json\n{"sufficient":false,"scope":"document","keywords":"pasaporte AND caducidad"}\n```',
      ),
    ).toEqual({
      sufficient: false,
      plan: {scope: 'document', keywords: 'pasaporte AND caducidad'},
    });
  });

  it('fails open without inventing a retry', () => {
    expect(parseRaguEvidenceAssessment('{"sufficient":false}')).toEqual({
      sufficient: false,
      plan: undefined,
    });
    expect(parseRaguEvidenceAssessment('I cannot answer')).toBeUndefined();
    expect(parseRaguEvidenceAssessment('{}')).toBeUndefined();
  });
});
