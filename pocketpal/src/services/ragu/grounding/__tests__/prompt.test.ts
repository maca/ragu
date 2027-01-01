import {
  buildGroundedPrompt,
  estimateTokens,
  GROUNDING_DEFAULTS,
} from '../index';
import type {RaguSource} from '../types';
import {
  deQuestion,
  enQuestion,
  esQuestion,
  invoiceMail,
  leasePage,
  rentaPage1,
  rentaPage2,
  unrelatedPage,
} from './fixtures';

function longSource(index: number, target: string): RaguSource {
  const filler = `section ${index} boilerplate text about routine administration. `;
  return {
    hash: `long-${index}`,
    path: `/fixture/documents/Batch/File-${index}.pdf`,
    kind: 'document',
    page: index + 1,
    score: 1 - index / 100,
    route: 'L',
    text: `${filler.repeat(25)}` + `${target} ` + `${filler.repeat(25)}`,
  };
}

describe('buildGroundedPrompt', () => {
  it('builds a deterministic grounded prompt for Spanish tax pages', () => {
    const prompt = buildGroundedPrompt(esQuestion, [rentaPage1, rentaPage2]);
    expect(prompt.sources).toEqual([rentaPage1, rentaPage2]);
    expect(prompt.sources[0]).toBe(rentaPage1);
    expect(prompt.sources[1]).toBe(rentaPage2);
    expect(prompt.text).toContain(esQuestion);
    expect(prompt.text).toContain(
      '[1] Document: /fixture/documents/Impuestos/Renta-2024.pdf, page 1',
    );
    expect(prompt.text).toContain(
      '[2] Document: /fixture/documents/Impuestos/Renta-2024.pdf, page 2',
    );
    expect(prompt.text).toContain('1.234,56 EUR');
    expect(prompt.text).toContain(
      'Answer in the same language as the question.',
    );
    expect(prompt.text).toContain('evidence is insufficient');
    expect(prompt.text).toContain(
      'Quote amounts, dates, and reference numbers',
    );
    expect(prompt.excerptCharacters).toBe(
      rentaPage1.text.length + rentaPage2.text.length,
    );
    expect(buildGroundedPrompt(esQuestion, [rentaPage1, rentaPage2])).toEqual(
      prompt,
    );
  });

  it('includes German document provenance and exact lease amounts', () => {
    const prompt = buildGroundedPrompt(deQuestion, [leasePage]);
    expect(prompt.sources).toEqual([leasePage]);
    expect(prompt.text).toContain(deQuestion);
    expect(prompt.text).toContain(
      '[1] Document: /fixture/documents/Wohnung/Mietvertrag.pdf, page 1',
    );
    expect(prompt.text).toContain('1.500,00 EUR');
  });

  it('includes English mail provenance and exact invoice references', () => {
    const prompt = buildGroundedPrompt(enQuestion, [invoiceMail]);
    expect(prompt.sources).toEqual([invoiceMail]);
    expect(prompt.text).toContain(enQuestion);
    expect(prompt.text).toContain(
      '[1] Mail: /fixture/Mail/invoice.eml, page 1 ' +
        '(subject: Consulting invoice; from: billing@example.test; ' +
        'date: 2026-01-04T10:00:00+00:00; thread: thread-invoice)',
    );
    expect(prompt.text).toContain('INV-2026-042');
    expect(prompt.text).toContain('EUR 240.00');
  });

  it('explains insufficient evidence when no usable sources exist', () => {
    const blank = {...unrelatedPage, hash: 'blank', text: '  \n '};
    for (const sources of [[], [blank], [blank, {...blank, hash: 'b2'}]]) {
      const prompt = buildGroundedPrompt('What is the amount?', sources);
      expect(prompt.sources).toEqual([]);
      expect(prompt.excerptCharacters).toBe(0);
      expect(prompt.text).toContain('There is insufficient evidence');
      expect(prompt.text).toContain('do not invent an answer or citations');
      expect(prompt.text).not.toContain('Sources:\n');
    }
    const disabled = buildGroundedPrompt(esQuestion, [rentaPage2], {
      maxSources: 0,
    });
    expect(disabled.sources).toEqual([]);
    expect(disabled.text).toContain('There is insufficient evidence');
  });

  it('deduplicates pages and caps the number of sources', () => {
    const duplicate = {
      ...rentaPage1,
      text: `  ${rentaPage1.text}  `,
    };
    const textCopy = {
      ...invoiceMail,
      hash: 'mail-copy',
      path: '/fixture/Attachments/mail-copy.txt',
      kind: 'attachment' as const,
    };
    const prompt = buildGroundedPrompt(
      esQuestion,
      [rentaPage1, duplicate, rentaPage2, invoiceMail, textCopy, unrelatedPage],
      {maxSources: 3},
    );
    expect(prompt.sources).toEqual([rentaPage1, rentaPage2, invoiceMail]);
    expect(prompt.text).toContain('[1]');
    expect(prompt.text).toContain('[2]');
    expect(prompt.text).toContain('[3]');
    expect(prompt.text).not.toContain('[4]');
  });

  it('keeps exact references when selecting a bounded excerpt from a long page', () => {
    const page = longSource(0, 'Invoice INV-2026-042 total due: EUR 240.00.');
    const prompt = buildGroundedPrompt(enQuestion, [page], {
      maxExcerptCharacters: 130,
    });
    expect(prompt.sources).toEqual([page]);
    expect(prompt.text).toContain('INV-2026-042');
    expect(prompt.text).toContain('EUR 240.00');
    expect(prompt.excerptCharacters).toBeLessThanOrEqual(130);
    expect(prompt.excerptCharacters).toBeGreaterThan(0);
    expect(prompt.text).not.toContain(page.text);
    expect(prompt.text).toContain('…');
  });

  it('respects prompt character and token bounds while keeping ranked sources', () => {
    const sources = [
      longSource(0, 'First amount: 10.00 EUR.'),
      longSource(1, 'Second amount: 20.00 EUR.'),
      longSource(2, 'Third amount: 30.00 EUR.'),
      longSource(3, 'Fourth amount: 40.00 EUR.'),
      longSource(4, 'Fifth amount: 50.00 EUR.'),
    ];
    const charLimited = buildGroundedPrompt(esQuestion, sources, {
      maxSources: 5,
      maxExcerptCharacters: 200,
      maxPromptTokens: 100000,
      maxPromptCharacters: 1000,
    });
    expect(charLimited.text.length).toBeLessThanOrEqual(1000);
    expect(charLimited.sources.length).toBeGreaterThan(0);
    expect(charLimited.sources.length).toBeLessThan(5);
    expect(charLimited.sources[0]).toBe(sources[0]);
    expect(charLimited.excerptCharacters).toBeLessThanOrEqual(
      charLimited.sources.length * 200,
    );

    const tokenLimited = buildGroundedPrompt(esQuestion, sources, {
      maxSources: 5,
      maxExcerptCharacters: 200,
      maxPromptTokens: 400,
      maxPromptCharacters: 100000,
    });
    expect(estimateTokens(tokenLimited.text)).toBeLessThanOrEqual(400);
    expect(tokenLimited.sources.length).toBeGreaterThan(0);
    expect(tokenLimited.sources.length).toBeLessThan(5);
    expect(tokenLimited.sources[0]).toBe(sources[0]);
  });

  it('bounds token-dense multilingual excerpts and questions', () => {
    const denseSource: RaguSource = {
      hash: 'dense',
      path: '/fixture/documents/Dense.pdf',
      kind: 'document',
      page: 1,
      score: 1,
      route: 'L',
      text: `${'合同其他条款。'.repeat(80)}租金为 1.500,00 EUR。${'合同其他条款。'.repeat(80)}`,
    };
    const longQuestion = `租金是多少？${'请说明依据。'.repeat(80)}`;
    const prompt = buildGroundedPrompt(longQuestion, [denseSource], {
      maxPromptTokens: 220,
      maxPromptCharacters: 100000,
      maxExcerptCharacters: 400,
    });
    expect(estimateTokens(prompt.text)).toBeLessThanOrEqual(220);
    expect(prompt.text.length).toBeLessThanOrEqual(100000);
    expect(prompt.text).toContain('Question:');
  });

  it('hard-bounds the prompt even for tiny budgets', () => {
    const prompt = buildGroundedPrompt(esQuestion, [rentaPage2], {
      maxPromptTokens: 10,
      maxPromptCharacters: 10,
    });
    expect(prompt.text.length).toBeLessThanOrEqual(10);
    expect(estimateTokens(prompt.text)).toBeLessThanOrEqual(10);
    expect(prompt.sources).toEqual([]);
    expect(prompt.excerptCharacters).toBe(0);
  });

  it('rejects invalid limits', () => {
    expect(() =>
      buildGroundedPrompt(esQuestion, [rentaPage2], {maxSources: -1}),
    ).toThrow(RangeError);
    expect(() =>
      buildGroundedPrompt(esQuestion, [rentaPage2], {
        maxPromptTokens: 0,
      }),
    ).toThrow(RangeError);
  });

  it('exposes conservative defaults', () => {
    expect(GROUNDING_DEFAULTS).toEqual({
      maxSources: 8,
      maxExcerptCharacters: 1200,
      maxPromptTokens: 2048,
      maxPromptCharacters: 8192,
    });
  });
});
