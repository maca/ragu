import {dedupeSources} from '../dedupe';
import {invoiceMail, rentaPage1, rentaPage2} from './fixtures';

describe('dedupeSources', () => {
  it('keeps the first occurrence of the same document page', () => {
    const duplicate = {...rentaPage1, score: 0.1, text: rentaPage1.text};
    const result = dedupeSources([rentaPage1, duplicate, rentaPage2]);
    expect(result).toEqual([rentaPage1, rentaPage2]);
    expect(result[0]).toBe(rentaPage1);
  });

  it('drops later sources with identical normalized text across documents', () => {
    const copy = {
      ...invoiceMail,
      hash: 'different-hash',
      path: '/fixture/Attachments/invoice.txt',
      kind: 'attachment' as const,
    };
    const result = dedupeSources([invoiceMail, copy]);
    expect(result).toEqual([invoiceMail]);
  });

  it('skips blank or whitespace-only sources', () => {
    const blank = {...rentaPage1, hash: 'blank', text: ' \n\t '};
    expect(dedupeSources([blank, rentaPage1])).toEqual([rentaPage1]);
  });

  it('preserves retrieval order', () => {
    const result = dedupeSources([rentaPage2, rentaPage1, invoiceMail]);
    expect(result.map(source => source.page)).toEqual([2, 1, 1]);
    expect(result.map(source => source.path)).toEqual([
      rentaPage2.path,
      rentaPage1.path,
      invoiceMail.path,
    ]);
  });
});
