import {
  estimateTokens,
  buildQueryTermWeights,
  normalizeSingleLine,
  normalizeWhitespace,
  selectExcerpt,
  selectExcerptWithTerms,
  sliceSafe,
} from '../text';

describe('grounding text helpers', () => {
  it('normalizes whitespace without changing amounts, references or accents', () => {
    const input =
      '  Resultado\tde la declaración: 1.234,56 EUR \r\n\r\n\r\n  Domiciliación\u00a0bancaria.  ';
    expect(normalizeWhitespace(input)).toBe(
      'Resultado de la declaración: 1.234,56 EUR\n\nDomiciliación bancaria.',
    );
    expect(normalizeSingleLine(input)).toBe(
      'Resultado de la declaración: 1.234,56 EUR Domiciliación bancaria.',
    );
  });

  it('estimates tokens deterministically and conservatively for dense scripts', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('税收')).toBe(2);
    expect(estimateTokens('a税收b')).toBe(3);
  });

  it('selects the window around matched terms and keeps exact amounts intact', () => {
    const text = `${'Lorem ipsum dolor sit amet. '.repeat(
      40,
    )}Resultado de la declaración: 1.234,56 EUR. ${'Domiciliación bancaria. '.repeat(
      40,
    )}`;
    const question = '¿Cuál es el resultado de mi declaración de 2024?';
    const excerpt = selectExcerpt(text, question, 140);
    expect(excerpt.length).toBeLessThanOrEqual(140);
    expect(excerpt).toContain('Resultado de la declaración');
    expect(excerpt).toContain('1.234,56 EUR');
    expect(excerpt.startsWith('…')).toBe(true);
    expect(selectExcerpt(text, question, 140)).toBe(excerpt);
  });

  it('prioritizes exact identifiers and references over ordinary words', () => {
    const text = `Invoice cover page. ${'Notes about support. '.repeat(
      50,
    )}Invoice INV-2026-042 for consulting services. Total due: EUR 240.00. ${'Terms and conditions. '.repeat(
      50,
    )}`;
    const excerpt = selectExcerpt(
      text,
      'What is the total due on invoice INV-2026-042?',
      140,
    );
    expect(excerpt.length).toBeLessThanOrEqual(140);
    expect(excerpt).toContain('INV-2026-042');
    expect(excerpt).toContain('EUR 240.00');
  });

  it('matches accented questions against unaccented source text', () => {
    const text = `${'relleno '.repeat(
      80,
    )}Resultado de la declaracion: 99 EUR. ${'relleno '.repeat(80)}`;
    const excerpt = selectExcerpt(text, '¿Cuál es la declaración?', 90);
    expect(excerpt).toContain('declaracion: 99 EUR');
    expect(excerpt.length).toBeLessThanOrEqual(90);
  });

  it('matches Chinese questions by character terms', () => {
    const text = `${'合同其他条款。'.repeat(
      40,
    )}租金为 1.500,00 EUR。${'合同其他条款。'.repeat(40)}`;
    const excerpt = selectExcerpt(text, '租金是多少？', 80);
    expect(excerpt).toContain('租金为 1.500,00 EUR');
    expect(excerpt.length).toBeLessThanOrEqual(80);
  });

  it('returns a deterministic prefix when no query term matches', () => {
    const text = 'alpha beta gamma delta epsilon zeta eta theta iota kappa';
    const question = 'unrelated question words';
    const excerpt = selectExcerpt(text, question, 20);
    expect(excerpt.length).toBeLessThanOrEqual(20);
    expect(excerpt.startsWith('alpha beta')).toBe(true);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(selectExcerpt(text, question, 20)).toBe(excerpt);
  });

  it('returns short text unchanged', () => {
    const text = 'Resultado: 1.234,56 EUR.';
    expect(selectExcerpt(text, 'resultado', 200)).toBe(text);
  });

  it('never splits surrogate pairs at slice boundaries', () => {
    const text = `${'a'.repeat(58)}😀${'b'.repeat(60)}`;
    const sliced = sliceSafe(text, 0, 59);
    expect(sliced).toBe('a'.repeat(58));
    expect(sliceSafe(text, 0, 60)).toBe(`${'a'.repeat(58)}😀`);
  });

  it('builds term weights that favor numbers and identifiers', () => {
    const weights = buildQueryTermWeights('invoice INV-2026-042 2024');
    expect(weights.get('inv-2026-042')!).toBeGreaterThan(weights.get('2024')!);
    expect(weights.get('2024')!).toBeGreaterThan(weights.get('invoice')!);
  });

  it('rejects non-positive excerpt budgets', () => {
    expect(() => selectExcerptWithTerms('abc', new Map(), 0)).toThrow(
      RangeError,
    );
    expect(() => selectExcerpt('abc', 'a', Number.NaN)).toThrow(RangeError);
  });
});
