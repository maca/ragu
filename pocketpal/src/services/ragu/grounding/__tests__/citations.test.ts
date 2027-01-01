import {
  formatCitation,
  formatCitationList,
  formatCitationMarker,
  formatSourceProvenance,
} from '../citations';
import {invoiceMail, leasePage, rentaPage2} from './fixtures';

describe('citation formatting', () => {
  it('formats document provenance with path and page', () => {
    expect(formatSourceProvenance(rentaPage2)).toBe(
      'Document: /fixture/documents/Impuestos/Renta-2024.pdf, page 2',
    );
    expect(formatCitation(rentaPage2, 1)).toBe(
      '[1] Document: /fixture/documents/Impuestos/Renta-2024.pdf, page 2',
    );
  });

  it('formats mail provenance with subject, sender, date and thread', () => {
    expect(formatSourceProvenance(invoiceMail)).toBe(
      'Mail: /fixture/Mail/invoice.eml, page 1 ' +
        '(subject: Consulting invoice; from: billing@example.test; ' +
        'date: 2026-01-04T10:00:00+00:00; thread: thread-invoice)',
    );
    expect(formatCitation(invoiceMail, 2)).toBe(
      '[2] Mail: /fixture/Mail/invoice.eml, page 1 ' +
        '(subject: Consulting invoice; from: billing@example.test; ' +
        'date: 2026-01-04T10:00:00+00:00; thread: thread-invoice)',
    );
  });

  it('preserves partial mail provenance and labels attachments', () => {
    const attachment = {
      ...invoiceMail,
      path: '/fixture/Mail/invoice.eml#2/statement.pdf',
      kind: 'attachment' as const,
      page: 3,
      mail: {subject: 'Line\n one\r\ninvoice'},
    };
    expect(formatSourceProvenance(attachment)).toBe(
      'Attachment: /fixture/Mail/invoice.eml#2/statement.pdf, page 3 ' +
        '(subject: Line one invoice)',
    );
  });

  it('omits empty mail fields without leaving empty parentheses', () => {
    const bareMail = {
      ...invoiceMail,
      mail: {subject: '  ', from: '', date: undefined, thread: 't-1'},
    };
    expect(formatSourceProvenance(bareMail)).toBe(
      'Mail: /fixture/Mail/invoice.eml, page 1 (thread: t-1)',
    );
    expect(
      formatSourceProvenance({
        ...leasePage,
        kind: 'document',
        mail: undefined,
      }),
    ).toBe('Document: /fixture/documents/Wohnung/Mietvertrag.pdf, page 1');
  });

  it('numbers citation markers and lists', () => {
    expect(formatCitationMarker(1)).toBe('[1]');
    expect(formatCitationMarker(12)).toBe('[12]');
    expect(formatCitationList([rentaPage2, leasePage])).toEqual([
      '[1] Document: /fixture/documents/Impuestos/Renta-2024.pdf, page 2',
      '[2] Document: /fixture/documents/Wohnung/Mietvertrag.pdf, page 1',
    ]);
  });

  it('rejects invalid citation indexes', () => {
    expect(() => formatCitationMarker(0)).toThrow(RangeError);
    expect(() => formatCitationMarker(1.5)).toThrow(RangeError);
    expect(() => formatCitationMarker(Number.NaN)).toThrow(RangeError);
  });
});
