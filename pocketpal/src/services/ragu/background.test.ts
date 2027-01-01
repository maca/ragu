import {NativeModules} from 'react-native';

import {
  answerSnippet,
  raguBackgroundNative,
  sourceLabel,
  sourceSummary,
} from './background';
import type {RaguSource} from '../../screens/DocumentsScreen/types';

const source = (overrides: Partial<RaguSource> = {}): RaguSource => ({
  hash: 'hash-1',
  path: '/Documents/Impuestos/Renta 2025.pdf',
  kind: 'document',
  page: 2,
  score: 0.9,
  route: 'L',
  text: 'Resultado: 1.234,56 EUR',
  ...overrides,
});

describe('ragu background bridge helpers', () => {
  it('formats a source label with filename and page', () => {
    expect(sourceLabel(source())).toBe('Renta 2025.pdf p.2');
  });

  it('summarizes unique sources and truncates extras', () => {
    const summary = sourceSummary([
      source(),
      source({hash: 'b', path: '/a/B.pdf', page: 1}),
      source({hash: 'c', path: '/a/C.pdf', page: 3}),
      source({hash: 'd', path: '/a/D.pdf', page: 4}),
    ]);
    expect(summary).toContain('4 sources');
    expect(summary).toContain('+1 more');
    expect(summary).not.toContain('D.pdf');
  });

  it('normalizes and bounds answer snippets', () => {
    expect(answerSnippet('  hello\n\nworld  ')).toBe('hello world');
    const long = answerSnippet('x'.repeat(300), 20);
    expect(long.length).toBe(20);
    expect(long.endsWith('…')).toBe(true);
  });

  it('is a safe no-op when the native module is unavailable', async () => {
    const original = NativeModules.RaguBackgroundModule;
    NativeModules.RaguBackgroundModule = undefined;
    expect(raguBackgroundNative.isAvailable()).toBe(false);
    await expect(
      raguBackgroundNative.start({
        jobId: 'j',
        sessionId: 's',
        question: 'q',
        title: 't',
        text: 'x',
        stopLabel: 'Stop',
      }),
    ).resolves.toBe(false);
    await expect(raguBackgroundNative.getActiveJob()).resolves.toBeNull();
    await expect(
      raguBackgroundNative.getInitialOpenSession(),
    ).resolves.toBeNull();
    NativeModules.RaguBackgroundModule = original;
  });

  it('forwards calls to the native module', async () => {
    const original = NativeModules.RaguBackgroundModule;
    const native = {
      start: jest.fn(async () => true),
      updateProgress: jest.fn(async () => true),
      complete: jest.fn(async () => true),
      fail: jest.fn(async () => true),
      stop: jest.fn(async () => true),
      getActiveJob: jest.fn(async () => null),
      getInitialOpenSession: jest.fn(async () => 'session-1'),
    };
    NativeModules.RaguBackgroundModule = native;
    await expect(
      raguBackgroundNative.start({
        jobId: 'j',
        sessionId: 's',
        question: 'q',
        title: 't',
        text: 'x',
        stopLabel: 'Stop',
      }),
    ).resolves.toBe(true);
    expect(native.start).toHaveBeenCalledWith(
      expect.objectContaining({jobId: 'j', sessionId: 's'}),
    );
    await expect(raguBackgroundNative.getInitialOpenSession()).resolves.toBe(
      'session-1',
    );
    NativeModules.RaguBackgroundModule = original;
  });
});
