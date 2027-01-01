import {makeAutoObservable, runInAction} from 'mobx';
import {DeviceEventEmitter} from 'react-native';

import {ensureNotificationPermission} from '../utils/androidPermission';
import type {RaguProgress, RaguSource} from '../screens/DocumentsScreen/types';
import type {User} from '../utils/types';
import {
  RAGU_BACKGROUND_EVENTS,
  answerSnippet,
  raguBackgroundNative,
  sourceLabel,
  sourceSummary,
  type RaguBackgroundNativeJob,
} from '../services/ragu/background';
import {
  runRaguBackgroundTurn,
  type RaguBackgroundTurnResult,
} from '../services/ragu/backgroundTurn';
import {chatSessionStore} from './ChatSessionStore';
import {modelStore} from './ModelStore';
import {raguStore} from './RaguStore';
import {uiStore} from './UIStore';

export type RaguBackgroundJobStatus =
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface RaguBackgroundJobState {
  jobId: string;
  sessionId: string | null;
  question: string;
  status: RaguBackgroundJobStatus;
  stage: RaguProgress['stage'] | null;
  userMessageId?: string;
  assistantMessageId?: string;
  answer?: string;
  sources: RaguSource[];
  error?: string;
  startedAt: number;
  updatedAt: number;
  reattached?: boolean;
}

export interface StartRaguBackgroundParams {
  question: string;
  imageUris?: string[];
  spoken?: boolean;
  conversationId?: string;
  user?: User;
  assistant?: User;
  onTurnCreated?: (turnId: string) => void;
}

export interface RaguBackgroundOutcome {
  status: 'completed' | 'failed' | 'cancelled' | 'busy';
  sessionId?: string | null;
  userMessageId?: string;
  assistantMessageId?: string;
  answer?: string;
  sources?: RaguSource[];
  error?: string;
  errorRecorded?: boolean;
}

const STAGE_PERCENT: Record<RaguProgress['stage'], number> = {
  'loading-embedder': 10,
  embedding: 25,
  retrieving: 40,
  'loading-chat': 55,
  answering: 70,
};

const STAGE_KEYS: Record<
  RaguProgress['stage'],
  | 'stageLoadingEmbedder'
  | 'stageEmbedding'
  | 'stageRetrieving'
  | 'stageLoadingChat'
  | 'stageAnswering'
> = {
  'loading-embedder': 'stageLoadingEmbedder',
  embedding: 'stageEmbedding',
  retrieving: 'stageRetrieving',
  'loading-chat': 'stageLoadingChat',
  answering: 'stageAnswering',
};

function copy() {
  return (uiStore.l10n as any).chat?.raguBackground ?? {};
}

function stageText(stage: RaguProgress['stage']): string {
  const labels = copy();
  const fallback: Record<RaguProgress['stage'], string> = {
    'loading-embedder': 'Loading document embedder…',
    embedding: 'Embedding question…',
    retrieving: 'Searching documents…',
    'loading-chat': 'Reloading chat model…',
    answering: 'Answering…',
  };
  return labels[STAGE_KEYS[stage]] ?? fallback[stage];
}

function isStage(value: unknown): value is RaguProgress['stage'] {
  return (
    value === 'loading-embedder' ||
    value === 'embedding' ||
    value === 'retrieving' ||
    value === 'loading-chat' ||
    value === 'answering'
  );
}

function makeJobId(): string {
  return `ragu-bg-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

function normalizeNativeJob(
  job: RaguBackgroundNativeJob,
): RaguBackgroundJobState {
  return {
    jobId: job.jobId,
    sessionId: job.sessionId || null,
    question: job.question ?? '',
    status: 'running',
    stage: isStage(job.stage) ? job.stage : null,
    sources: [],
    startedAt: job.startedAt || Date.now(),
    updatedAt: Date.now(),
    reattached: true,
  };
}

export class RaguBackgroundStore {
  activeJob: RaguBackgroundJobState | null = null;
  lastJob: RaguBackgroundJobState | null = null;
  pendingOpenSessionId: string | null = null;

  private abortController: AbortController | null = null;
  private activePromise: Promise<RaguBackgroundOutcome> | null = null;
  private initialized = false;
  private subscriptions: Array<{remove: () => void}> = [];
  private nativeStarted = false;

  constructor() {
    makeAutoObservable(
      this,
      {
        abortController: false,
        activePromise: false,
        initialized: false,
        subscriptions: false,
        nativeStarted: false,
      } as any,
      {autoBind: true},
    );
  }

  get isJobRunning(): boolean {
    return (
      this.activeJob?.status === 'running' ||
      this.activeJob?.status === 'cancelling'
    );
  }

  get activeJobStage(): RaguProgress['stage'] | null {
    return this.isJobRunning ? (this.activeJob?.stage ?? null) : null;
  }

  isRunningForSession(sessionId?: string | null): boolean {
    if (!this.isJobRunning) {
      return false;
    }
    return !sessionId || !this.activeJob?.sessionId
      ? true
      : this.activeJob.sessionId === sessionId;
  }

  ensureInitialized(): void {
    if (this.initialized) {
      return;
    }
    this.initialized = true;
    try {
      this.subscriptions.push(
        DeviceEventEmitter.addListener(
          RAGU_BACKGROUND_EVENTS.OPEN_SESSION,
          (event?: {sessionId?: string}) => {
            if (event?.sessionId) {
              this.handleOpenSession(event.sessionId);
            }
          },
        ),
        DeviceEventEmitter.addListener(
          RAGU_BACKGROUND_EVENTS.STOP_REQUESTED,
          () => {
            this.cancelActiveJob('notification').catch(error => {
              console.warn('[Ragu background] notification stop failed', error);
            });
          },
        ),
        DeviceEventEmitter.addListener(
          RAGU_BACKGROUND_EVENTS.SERVICE_TIMEOUT,
          () => {
            this.cancelActiveJob('timeout').catch(error => {
              console.warn('[Ragu background] timeout cancel failed', error);
            });
          },
        ),
        DeviceEventEmitter.addListener(
          RAGU_BACKGROUND_EVENTS.SERVICE_FAILURE,
          () => {
            this.cancelActiveJob('service').catch(error => {
              console.warn('[Ragu background] service cancel failed', error);
            });
          },
        ),
      );
    } catch (error) {
      console.warn('[Ragu background] event subscription failed', error);
    }
  }

  init(): void {
    this.ensureInitialized();
    this.reattach().catch(error => {
      console.warn('[Ragu background] initial reattach failed', error);
    });
  }

  async reattach(): Promise<void> {
    this.ensureInitialized();
    try {
      const [nativeJob, openSession] = await Promise.all([
        raguBackgroundNative.getActiveJob(),
        raguBackgroundNative.getInitialOpenSession(),
      ]);
      if (openSession) {
        this.handleOpenSession(openSession);
      }
      if (nativeJob) {
        if (nativeJob.stopRequested) {
          await raguBackgroundNative.stop();
          if (this.activeJob?.reattached) {
            runInAction(() => {
              this.lastJob = {...this.activeJob!, status: 'cancelled'};
              this.activeJob = null;
            });
            this.syncReattachedUi();
          } else if (this.abortController) {
            this.abortController.abort();
          }
        } else if (!this.activeJob) {
          runInAction(() => {
            this.activeJob = normalizeNativeJob(nativeJob);
          });
        } else if (
          this.activeJob.jobId !== nativeJob.jobId &&
          !this.isJobRunning
        ) {
          runInAction(() => {
            this.activeJob = normalizeNativeJob(nativeJob);
          });
        }
      }
      this.syncReattachedUi();
    } catch (error) {
      console.warn('[Ragu background] reattach failed', error);
    }
  }

  handleOpenSession(sessionId: string): void {
    if (!sessionId) {
      return;
    }
    runInAction(() => {
      this.pendingOpenSessionId = sessionId;
    });
  }

  consumePendingOpenSession(): string | null {
    const sessionId = this.pendingOpenSessionId;
    if (sessionId) {
      runInAction(() => {
        this.pendingOpenSessionId = null;
      });
    }
    return sessionId;
  }

  async startRagTurn(
    params: StartRaguBackgroundParams,
  ): Promise<RaguBackgroundOutcome> {
    this.ensureInitialized();
    if (this.isJobRunning || this.activePromise) {
      return {status: 'busy'};
    }
    if (modelStore.isGenerationBusy || modelStore.isContextLoading) {
      return {status: 'busy'};
    }

    const jobId = makeJobId();
    const now = Date.now();
    const initialSessionId = chatSessionStore.activeSessionId ?? null;
    const controller = new AbortController();
    const job: RaguBackgroundJobState = {
      jobId,
      sessionId: initialSessionId,
      question: params.question,
      status: 'running',
      stage: null,
      sources: [],
      startedAt: now,
      updatedAt: now,
    };

    runInAction(() => {
      this.activeJob = job;
      this.lastJob = null;
    });
    this.abortController = controller;
    this.nativeStarted = false;

    modelStore.setInferencing(true);
    chatSessionStore.setIsGenerating(true);

    const updateJob = (patch: Partial<RaguBackgroundJobState>) => {
      if (!this.activeJob || this.activeJob.jobId !== jobId) {
        return;
      }
      runInAction(() => {
        this.activeJob = {
          ...this.activeJob!,
          ...patch,
          updatedAt: Date.now(),
        };
      });
    };

    const ensureNativeStarted = async (
      sessionId: string | null,
    ): Promise<void> => {
      if (this.nativeStarted) {
        return;
      }
      this.nativeStarted = true;
      await ensureNotificationPermission().catch(() => undefined);
      const labels = copy();
      await raguBackgroundNative.start({
        jobId,
        sessionId,
        question: params.question,
        title: labels.progressTitle ?? 'Answering from documents',
        text: labels.stageLoadingEmbedder ?? 'Loading document embedder…',
        percent: 5,
        stopLabel: labels.stop ?? 'Stop',
      });
    };

    const runs = (async (): Promise<RaguBackgroundOutcome> => {
      let result: RaguBackgroundTurnResult;
      try {
        result = await runRaguBackgroundTurn({
          jobId,
          question: params.question,
          imageUris: params.imageUris,
          spoken: params.spoken,
          conversationId: params.conversationId,
          user: params.user,
          assistant: params.assistant,
          signal: controller.signal,
          hooks: {
            onSession: async (sessionId, userMessageId) => {
              updateJob({sessionId, userMessageId});
              await ensureNativeStarted(sessionId);
            },
            onStage: stage => {
              updateJob({stage});
              const labels = copy();
              if (this.nativeStarted) {
                raguBackgroundNative
                  .updateProgress({
                    jobId,
                    sessionId: this.activeJob?.sessionId ?? null,
                    question: params.question,
                    stage,
                    title: labels.progressTitle ?? 'Answering from documents',
                    text: stageText(stage),
                    percent: STAGE_PERCENT[stage],
                    stopLabel: labels.stop ?? 'Stop',
                  })
                  .catch(() => undefined);
              }
            },
            onTurnCreated: (turnId, sources) => {
              updateJob({assistantMessageId: turnId, sources});
              params.onTurnCreated?.(turnId);
            },
            onAnswer: answer => {
              updateJob({answer});
            },
          },
        });
      } catch (error) {
        result = {
          status: controller.signal.aborted ? 'cancelled' : 'failed',
          sessionId: this.activeJob?.sessionId ?? initialSessionId,
          error: error instanceof Error ? error.message : String(error),
          errorRecorded: false,
        };
      }
      await this.finishJob(jobId, result);
      return {
        status: result.status,
        sessionId: result.sessionId,
        userMessageId: result.userMessageId,
        assistantMessageId: result.assistantMessageId,
        answer: result.answer,
        sources: result.sources,
        error: result.error,
        errorRecorded: result.errorRecorded,
      };
    })();

    this.activePromise = runs;
    try {
      return await runs;
    } finally {
      if (this.activePromise === runs) {
        this.activePromise = null;
      }
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  async cancelActiveJob(
    _reason: 'user' | 'notification' | 'timeout' | 'service' = 'user',
  ): Promise<void> {
    const job = this.activeJob;
    if (!job) {
      await raguBackgroundNative.stop();
      return;
    }
    updateStatus(this, job.jobId, 'cancelling');
    if (job.reattached && !this.abortController) {
      await raguBackgroundNative.stop();
      runInAction(() => {
        this.lastJob = {...job, status: 'cancelled', updatedAt: Date.now()};
        this.activeJob = null;
      });
      this.syncReattachedUi();
      return;
    }
    if (this.abortController) {
      this.abortController.abort();
    }
    await raguBackgroundNative.stop();
    if (this.activeJob?.reattached) {
      runInAction(() => {
        this.lastJob = {...job, status: 'cancelled', updatedAt: Date.now()};
        this.activeJob = null;
      });
      this.syncReattachedUi();
    }
  }

  private async finishJob(
    jobId: string,
    result: RaguBackgroundTurnResult,
  ): Promise<void> {
    const job = this.activeJob?.jobId === jobId ? this.activeJob : null;
    const sessionId = result.sessionId ?? job?.sessionId ?? null;
    const sources = result.sources ?? job?.sources ?? [];
    const labels = copy();
    const finished: RaguBackgroundJobState = {
      ...(job ?? {
        jobId,
        sessionId,
        question: '',
        status: 'running',
        stage: null,
        sources,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      }),
      sessionId,
      status: result.status,
      stage: null,
      answer: result.answer,
      sources,
      error: result.error,
      updatedAt: Date.now(),
    };

    if (result.status === 'completed') {
      const answer = result.answer ?? '';
      const snippet = answerSnippet(answer);
      await raguBackgroundNative.complete({
        jobId,
        sessionId,
        question: finished.question,
        title: labels.completeTitle ?? 'Answer ready',
        answer,
        snippet,
        sources: sources.map(source => ({label: sourceLabel(source)})),
        sourceSummary: sourceSummary(sources),
        openLabel: labels.open ?? 'Open chat',
      });
    } else if (result.status === 'failed') {
      await raguBackgroundNative.fail({
        jobId,
        sessionId,
        question: finished.question,
        title: labels.failedTitle ?? 'Document answer failed',
        error: answerSnippet(
          result.error ?? 'The answer could not be completed.',
        ),
        openLabel: labels.open ?? 'Open chat',
      });
    } else {
      await raguBackgroundNative.stop();
    }

    runInAction(() => {
      if (this.activeJob?.jobId === jobId || !this.activeJob) {
        this.lastJob = finished;
        this.activeJob = null;
      }
    });
    this.nativeStarted = false;
    this.abortController = null;
    modelStore.setInferencing(false);
    modelStore.setIsStreaming(false);
    chatSessionStore.setIsGenerating(false);
    raguStore.setChatStage(null);
  }

  private syncReattachedUi(): void {
    if (this.activeJob && this.isJobRunning) {
      if (this.activeJob.reattached) {
        modelStore.setInferencing(true);
        chatSessionStore.setIsGenerating(true);
      }
      if (this.activeJob.stage) {
        raguStore.setChatStage(this.activeJob.stage);
      }
    }
  }
}

function updateStatus(
  store: RaguBackgroundStore,
  jobId: string,
  status: RaguBackgroundJobState['status'],
): void {
  if (!store.activeJob || store.activeJob.jobId !== jobId) {
    return;
  }
  runInAction(() => {
    store.activeJob = {
      ...store.activeJob!,
      status,
      updatedAt: Date.now(),
    };
  });
}

export const raguBackgroundStore = new RaguBackgroundStore();
