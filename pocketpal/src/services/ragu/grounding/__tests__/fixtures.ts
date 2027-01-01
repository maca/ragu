import type {RaguSource} from '../types';

export const rentaPage1: RaguSource = {
  hash: '9314fe80449ba6d48b15ef76e5e1c69ba21cc4f22a390556c68e1b6aa9c70691',
  path: '/fixture/documents/Impuestos/Renta-2024.pdf',
  kind: 'document',
  page: 1,
  score: 0.91,
  route: 'L',
  text: 'Impuesto sobre la Renta de las Personas Físicas. Ejercicio 2024. Liquidación provisional.',
};

export const rentaPage2: RaguSource = {
  hash: '9314fe80449ba6d48b15ef76e5e1c69ba21cc4f22a390556c68e1b6aa9c70691',
  path: '/fixture/documents/Impuestos/Renta-2024.pdf',
  kind: 'document',
  page: 2,
  score: 0.87,
  route: 'L',
  text: 'Resultado de la declaración: 1.234,56 EUR. Domiciliación bancaria.',
};

export const leasePage: RaguSource = {
  hash: '25e02cfd2d3a7101fc12201c1519835742f19850d04f28243b452e599d5add8a',
  path: '/fixture/documents/Wohnung/Mietvertrag.pdf',
  kind: 'document',
  page: 1,
  score: 0.82,
  route: 'L',
  text: 'Mietvertrag für die Wohnung Musterstraße 8. Kaution: 1.500,00 EUR.',
};

export const invoiceMail: RaguSource = {
  hash: 'b5ec0c9ccaaad7768ea9def82a47770849fcbb76cfed362f418f73746b07599f',
  path: '/fixture/Mail/invoice.eml',
  kind: 'mail',
  page: 1,
  score: 0.9,
  route: 'M',
  text: 'Invoice INV-2026-042 for consulting services. Total due: EUR 240.00.',
  mail: {
    subject: 'Consulting invoice',
    from: 'billing@example.test',
    date: '2026-01-04T10:00:00+00:00',
    thread: 'thread-invoice',
  },
};

export const unrelatedPage: RaguSource = {
  hash: '1c55d9b826e8dfa994370e306ae8dc2e849f3e003381dc848a0b95f782c0c0e3',
  path: '/fixture/documents/Other/Notes.pdf',
  kind: 'document',
  page: 1,
  score: 0.2,
  route: 'L',
  text: 'A completely unrelated page about bicycle maintenance.',
};

export const esQuestion =
  '¿Cuál es el resultado de mi declaración de la renta de 2024?';
export const deQuestion = 'Welche Kaution steht im Mietvertrag?';
export const enQuestion = 'What is the total due on the consulting invoice?';
