import type {RaguDocumentKind, RaguMail, RaguSource} from './types';
import {normalizeSingleLine} from './text';

const KIND_LABELS: Record<RaguDocumentKind, string> = {
  document: 'Document',
  attachment: 'Attachment',
  mail: 'Mail',
};

export function formatCitationMarker(index: number): string {
  if (!Number.isInteger(index) || index < 1) {
    throw new RangeError('citation index must be a positive integer');
  }
  return `[${index}]`;
}

function mailFields(mail: RaguMail | undefined): string[] {
  if (!mail) {
    return [];
  }
  const fields: string[] = [];
  const add = (label: string, value: string | undefined) => {
    if (typeof value !== 'string') {
      return;
    }
    const clean = normalizeSingleLine(value);
    if (clean) {
      fields.push(`${label}: ${clean}`);
    }
  };
  add('subject', mail.subject);
  add('from', mail.from);
  add('date', mail.date);
  add('thread', mail.thread);
  return fields;
}

export function formatSourceProvenance(source: RaguSource): string {
  const kind = KIND_LABELS[source.kind] ?? 'Source';
  const path = normalizeSingleLine(source.path) || '(unknown path)';
  const page = Number.isFinite(source.page) ? `, page ${source.page}` : '';
  const details = mailFields(source.mail);
  const suffix = details.length > 0 ? ` (${details.join('; ')})` : '';
  return `${kind}: ${path}${page}${suffix}`;
}

export function formatCitation(source: RaguSource, index: number): string {
  return `${formatCitationMarker(index)} ${formatSourceProvenance(source)}`;
}

export function formatCitationList(sources: readonly RaguSource[]): string[] {
  return sources.map((source, index) => formatCitation(source, index + 1));
}
