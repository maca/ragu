const TOKEN_PATTERN =
  '[\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff]|[\\p{L}\\p{N}]+(?:[.,/:@+-][\\p{L}\\p{N}]+)*';
const CJK_PATTERN =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

interface PositionedToken {
  raw: string;
  folded: string;
  start: number;
  end: number;
}

export function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n?|\u2028|\u2029/g, '\n')
    .replace(/[\t\f\v\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/ {2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function normalizeSingleLine(text: string): string {
  return normalizeWhitespace(text).replace(/\n+/g, ' ');
}

function foldForMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

function tokenize(text: string): PositionedToken[] {
  const tokens: PositionedToken[] = [];
  const expression = new RegExp(TOKEN_PATTERN, 'gu');
  for (const match of text.matchAll(expression)) {
    const raw = match[0];
    if (match.index === undefined) {
      continue;
    }
    tokens.push({
      raw,
      folded: foldForMatch(raw),
      start: match.index,
      end: match.index + raw.length,
    });
  }
  return tokens;
}

export function buildQueryTermWeights(question: string): Map<string, number> {
  const weights = new Map<string, number>();
  for (const token of tokenize(question)) {
    const folded = token.folded;
    if (!folded) {
      continue;
    }
    const dense = CJK_PATTERN.test(token.raw);
    if (folded.length < 3 && !/\d/.test(folded) && !dense) {
      continue;
    }
    const base = 1 + Math.min(folded.length, 16) / 8;
    const digitBonus = /\d/.test(folded) ? 2 : 0;
    const separatorBonus = /[.,/:@+-]/.test(folded) ? 1 : 0;
    const weight = base + digitBonus + separatorBonus;
    const previous = weights.get(folded);
    if (previous === undefined || weight > previous) {
      weights.set(folded, weight);
    }
  }
  return weights;
}

export function estimateTokens(text: string): number {
  let dense = 0;
  let other = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    const isDense =
      (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0x20000 && codePoint <= 0x2fa1f);
    if (isDense) {
      dense += 1;
    } else {
      other += 1;
    }
  }
  return dense + Math.ceil(other / 4);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function sliceSafe(text: string, start: number, end: number): string {
  let from = Math.max(0, Math.min(start, text.length));
  let to = Math.max(from, Math.min(end, text.length));
  if (
    from > 0 &&
    isLowSurrogate(text.charCodeAt(from)) &&
    isHighSurrogate(text.charCodeAt(from - 1))
  ) {
    from += 1;
  }
  if (
    to < text.length &&
    isLowSurrogate(text.charCodeAt(to)) &&
    isHighSurrogate(text.charCodeAt(to - 1))
  ) {
    to -= 1;
  }
  return text.slice(from, to);
}

function lowerBound(starts: readonly number[], target: number): number {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] < target) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

export function selectExcerptWithTerms(
  normalizedText: string,
  queryTerms: ReadonlyMap<string, number>,
  maxCharacters: number,
): string {
  if (!Number.isFinite(maxCharacters) || maxCharacters < 1) {
    throw new RangeError('maxCharacters must be a positive finite number');
  }
  const limit = Math.floor(maxCharacters);
  if (normalizedText.length <= limit) {
    return normalizedText;
  }
  if (limit <= 2) {
    return sliceSafe(normalizedText, 0, limit);
  }

  const contentBudget = limit - 2;
  const tokens = tokenize(normalizedText);
  const matches: Array<{start: number; end: number; weight: number}> = [];
  for (const token of tokens) {
    const weight = queryTerms.get(token.folded);
    if (weight !== undefined) {
      matches.push({start: token.start, end: token.end, weight});
    }
  }

  let start = 0;
  if (matches.length > 0) {
    const starts = matches.map(match => match.start);
    const prefixSums = [0];
    for (const match of matches) {
      prefixSums.push(prefixSums[prefixSums.length - 1] + match.weight);
    }
    const scoreWindow = (from: number, to: number): number => {
      const first = lowerBound(starts, from);
      const last = lowerBound(starts, to);
      let score = prefixSums[last] - prefixSums[first];
      if (last > first && matches[last - 1].end > to) {
        score -= matches[last - 1].weight;
      }
      return score;
    };

    const candidates = new Set<number>([0]);
    for (const match of matches) {
      const centered =
        match.start -
        Math.floor((contentBudget - (match.end - match.start)) / 2);
      const clamped = Math.max(
        0,
        Math.min(centered, normalizedText.length - contentBudget),
      );
      candidates.add(clamped);
    }

    let bestStart = 0;
    let bestScore = -1;
    for (const candidate of candidates) {
      const clamped = Math.max(
        0,
        Math.min(candidate, normalizedText.length - contentBudget),
      );
      const score = scoreWindow(clamped, clamped + contentBudget);
      if (score > bestScore || (score === bestScore && clamped < bestStart)) {
        bestScore = score;
        bestStart = clamped;
      }
    }
    start = bestStart;
  }

  let end = Math.min(normalizedText.length, start + contentBudget);
  if (
    start > 0 &&
    isLowSurrogate(normalizedText.charCodeAt(start)) &&
    isHighSurrogate(normalizedText.charCodeAt(start - 1))
  ) {
    start += 1;
  }
  if (
    end < normalizedText.length &&
    isLowSurrogate(normalizedText.charCodeAt(end)) &&
    isHighSurrogate(normalizedText.charCodeAt(end - 1))
  ) {
    end -= 1;
  }

  const excerpt = normalizedText.slice(start, end).trim();
  const result = `${start > 0 ? '…' : ''}${excerpt}${
    end < normalizedText.length ? '…' : ''
  }`;
  return result.length <= limit ? result : sliceSafe(result, 0, limit);
}

export function selectExcerpt(
  text: string,
  question: string,
  maxCharacters: number,
): string {
  return selectExcerptWithTerms(
    normalizeWhitespace(text),
    buildQueryTermWeights(question),
    maxCharacters,
  );
}
