import type {RaguSource} from './types';
import {normalizeWhitespace} from './text';

export function dedupeSources(sources: readonly RaguSource[]): RaguSource[] {
  const unique: RaguSource[] = [];
  const seenPages = new Set<string>();
  const seenTexts = new Set<string>();

  for (const source of sources) {
    if (!source || typeof source.text !== 'string') {
      continue;
    }
    const text = normalizeWhitespace(source.text);
    if (!text) {
      continue;
    }
    const pageKey = `${source.hash}\u0000${source.page}`;
    if (seenPages.has(pageKey) || seenTexts.has(text)) {
      continue;
    }
    seenPages.add(pageKey);
    seenTexts.add(text);
    unique.push(source);
  }

  return unique;
}
