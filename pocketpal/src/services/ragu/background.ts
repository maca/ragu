import {NativeModules} from 'react-native';

import type {RaguSource} from '../../screens/DocumentsScreen/types';

export const RAGU_BACKGROUND_EVENTS = {
  OPEN_SESSION: 'RaguBackgroundOpenSession',
  STOP_REQUESTED: 'RaguBackgroundStopRequested',
  SERVICE_TIMEOUT: 'RaguBackgroundServiceTimeout',
  SERVICE_FAILURE: 'RaguBackgroundServiceFailure',
} as const;

export interface RaguBackgroundSourceSummary {
  label: string;
}

export interface RaguBackgroundNativeJob {
  jobId: string;
  sessionId?: string | null;
  question: string;
  stage?: string | null;
  startedAt?: number;
  stopRequested?: boolean;
}

export interface RaguBackgroundStartOptions {
  jobId: string;
  sessionId: string | null;
  question: string;
  title: string;
  text: string;
  percent?: number;
  stopLabel: string;
}

export interface RaguBackgroundProgressOptions {
  jobId: string;
  sessionId: string | null;
  question?: string;
  stage?: string | null;
  title: string;
  text: string;
  percent?: number;
  stopLabel: string;
}

export interface RaguBackgroundCompleteOptions {
  jobId: string;
  sessionId: string | null;
  question: string;
  title: string;
  answer: string;
  snippet: string;
  sources: RaguBackgroundSourceSummary[];
  sourceSummary: string;
  openLabel?: string;
}

export interface RaguBackgroundFailOptions {
  jobId: string;
  sessionId: string | null;
  question: string;
  title: string;
  error: string;
  openLabel?: string;
}

interface RaguBackgroundNativeModule {
  start(options: RaguBackgroundStartOptions): Promise<boolean>;
  updateProgress(options: RaguBackgroundProgressOptions): Promise<boolean>;
  complete(options: RaguBackgroundCompleteOptions): Promise<boolean>;
  fail(options: RaguBackgroundFailOptions): Promise<boolean>;
  stop(): Promise<boolean>;
  getActiveJob(): Promise<RaguBackgroundNativeJob | null>;
  getInitialOpenSession(): Promise<string | null>;
}

function nativeModule(): RaguBackgroundNativeModule | undefined {
  return NativeModules.RaguBackgroundModule as
    | RaguBackgroundNativeModule
    | undefined;
}

async function callNative<T>(
  method: string,
  call: (module: RaguBackgroundNativeModule) => Promise<T>,
  fallback: T,
): Promise<T> {
  const module = nativeModule();
  if (!module || typeof (module as any)[method] !== 'function') {
    return fallback;
  }
  try {
    return await call(module);
  } catch (error) {
    console.warn(`[Ragu background] native ${method} failed`, error);
    return fallback;
  }
}

export function sourceLabel(source: RaguSource): string {
  const path = source.path || source.hash;
  const filename = path.split('/').pop() || path;
  const page = source.page ? ` p.${source.page}` : '';
  return `${filename}${page}`;
}

export function sourceSummary(sources: RaguSource[]): string {
  const labels = [...new Set(sources.map(sourceLabel))];
  if (labels.length === 0) {
    return 'No sources';
  }
  const shown = labels.slice(0, 3).join(', ');
  const extra = labels.length > 3 ? ` +${labels.length - 3} more` : '';
  return `${labels.length} source${labels.length === 1 ? '' : 's'} · ${shown}${extra}`;
}

export function answerSnippet(answer: string, limit = 240): string {
  const normalized = answer.replace(/\s+/g, ' ').trim();
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 1).trimEnd()}…`;
}

export const raguBackgroundNative = {
  isAvailable: () => !!nativeModule(),
  start: (options: RaguBackgroundStartOptions) =>
    callNative('start', module => module.start(options), false),
  updateProgress: (options: RaguBackgroundProgressOptions) =>
    callNative(
      'updateProgress',
      module => module.updateProgress(options),
      false,
    ),
  complete: (options: RaguBackgroundCompleteOptions) =>
    callNative('complete', module => module.complete(options), false),
  fail: (options: RaguBackgroundFailOptions) =>
    callNative('fail', module => module.fail(options), false),
  stop: () => callNative('stop', module => module.stop(), false),
  getActiveJob: () =>
    callNative('getActiveJob', module => module.getActiveJob(), null),
  getInitialOpenSession: () =>
    callNative(
      'getInitialOpenSession',
      module => module.getInitialOpenSession(),
      null,
    ),
};
