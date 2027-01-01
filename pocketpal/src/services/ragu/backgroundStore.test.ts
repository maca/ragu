import {DeviceEventEmitter} from 'react-native';

import {
  RaguBackgroundStore,
  type RaguBackgroundJobState,
} from '../../store/RaguBackgroundStore';

jest.mock('./backgroundTurn', () => ({
  runRaguBackgroundTurn: jest.fn(),
  RaguBackgroundCancelledError: class RaguBackgroundCancelledError extends Error {},
}));

jest.mock('./background', () => {
  const actual = jest.requireActual('./background');
  return {
    ...actual,
    raguBackgroundNative: {
      start: jest.fn(async () => true),
      updateProgress: jest.fn(async () => true),
      complete: jest.fn(async () => true),
      fail: jest.fn(async () => true),
      stop: jest.fn(async () => true),
      getActiveJob: jest.fn(async () => null),
      getInitialOpenSession: jest.fn(async () => null),
    },
  };
});

jest.mock('../../utils/androidPermission', () => ({
  ensureNotificationPermission: jest.fn(async () => undefined),
}));

jest.mock('../../store/ChatSessionStore', () => ({
  chatSessionStore: {
    activeSessionId: 'session-1',
    setIsGenerating: jest.fn(),
    setActiveSession: jest.fn(async () => undefined),
  },
}));

jest.mock('../../store/ModelStore', () => ({
  modelStore: {
    isGenerationBusy: false,
    isContextLoading: false,
    setInferencing: jest.fn(),
    setIsStreaming: jest.fn(),
  },
}));

jest.mock('../../store/UIStore', () => ({
  uiStore: {
    l10n: {
      chat: {
        completionFailed: 'Completion failed: ',
        modelNotLoaded: 'Model not loaded.',
        raguBackground: {
          progressTitle: 'Answering from documents',
          stageLoadingEmbedder: 'Loading document embedder…',
          stageEmbedding: 'Embedding question…',
          stageRetrieving: 'Searching documents…',
          stageLoadingChat: 'Reloading chat model…',
          stageAnswering: 'Answering…',
          completeTitle: 'Answer ready',
          failedTitle: 'Document answer failed',
          stop: 'Stop',
          open: 'Open chat',
          busy: 'Finish the current document question before asking another.',
        },
      },
    },
  },
}));

jest.mock('../../store/RaguStore', () => ({
  raguStore: {
    setChatStage: jest.fn(),
  },
}));

const {runRaguBackgroundTurn: mockRunTurn} = require('./backgroundTurn');
const {raguBackgroundNative: mockNative} = require('./background');
const {chatSessionStore} = require('../../store/ChatSessionStore');
const {modelStore} = require('../../store/ModelStore');
const {raguStore} = require('../../store/RaguStore');

const source = {
  hash: 'hash-1',
  path: '/Documents/Renta.pdf',
  kind: 'document' as const,
  page: 2,
  score: 0.9,
  route: 'L',
  text: 'Resultado: 1.234,56 EUR.',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

describe('RaguBackgroundStore', () => {
  let removeSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockNative.getActiveJob.mockResolvedValue(null);
    mockNative.getInitialOpenSession.mockResolvedValue(null);
    chatSessionStore.activeSessionId = 'session-1';
    removeSpy = jest
      .spyOn(DeviceEventEmitter, 'addListener')
      .mockImplementation(() => ({remove: jest.fn()}) as any);
  });

  afterEach(() => {
    removeSpy.mockRestore();
  });

  it('rejects a duplicate concurrent send while a job is running', async () => {
    const turn = deferred<{
      status: 'completed';
      sessionId: string;
      userMessageId: string;
      assistantMessageId: string;
      answer: string;
      sources: (typeof source)[];
    }>();
    let hooks: any;
    mockRunTurn.mockImplementation((params: any) => {
      hooks = params.hooks;
      return turn.promise;
    });

    const store = new RaguBackgroundStore();
    const first = store.startRagTurn({question: 'What is due?'});
    await Promise.resolve();
    await Promise.resolve();

    const second = await store.startRagTurn({question: 'Duplicate?'});
    expect(second.status).toBe('busy');
    expect(mockRunTurn).toHaveBeenCalledTimes(1);
    expect(store.isJobRunning).toBe(true);
    expect(chatSessionStore.setIsGenerating).toHaveBeenCalledWith(true);
    expect(modelStore.setInferencing).toHaveBeenCalledWith(true);

    await hooks.onSession('session-1', 'user-1');
    hooks.onStage('answering');
    hooks.onTurnCreated('assistant-1', [source]);

    expect(mockNative.start).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        question: 'What is due?',
      }),
    );
    expect(mockNative.updateProgress).toHaveBeenCalledWith(
      expect.objectContaining({stage: 'answering', percent: 70}),
    );

    turn.resolve({
      status: 'completed',
      sessionId: 'session-1',
      userMessageId: 'user-1',
      assistantMessageId: 'assistant-1',
      answer: 'The total due is EUR 240.00 [1].',
      sources: [source],
    });
    const outcome = await first;
    expect(outcome.status).toBe('completed');
    expect(store.activeJob).toBeNull();
    expect(store.lastJob?.status).toBe('completed');
    expect(mockNative.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        answer: 'The total due is EUR 240.00 [1].',
        sources: [{label: 'Renta.pdf p.2'}],
      }),
    );
    expect(store.isJobRunning).toBe(false);
    expect(modelStore.setInferencing).toHaveBeenLastCalledWith(false);
  });

  it('aborts the job and stops the native service on cancel', async () => {
    let signal: AbortSignal | undefined;
    mockRunTurn.mockImplementation(
      (params: any) =>
        new Promise(resolve => {
          signal = params.signal;
          params.signal.addEventListener('abort', () =>
            resolve({
              status: 'cancelled',
              sessionId: 'session-1',
            }),
          );
        }),
    );

    const store = new RaguBackgroundStore();
    const pending = store.startRagTurn({question: 'Cancel me'});
    await Promise.resolve();
    await Promise.resolve();
    expect(store.isJobRunning).toBe(true);

    await store.cancelActiveJob('notification');
    expect(signal?.aborted).toBe(true);
    expect(mockNative.stop).toHaveBeenCalled();
    const outcome = await pending;
    expect(outcome.status).toBe('cancelled');
    expect(store.activeJob).toBeNull();
    expect(store.lastJob?.status).toBe('cancelled');
  });

  it('reattaches an existing native job and pending open session', async () => {
    const nativeJob = {
      jobId: 'job-existing',
      sessionId: 'session-old',
      question: 'Old question',
      stage: 'retrieving',
      startedAt: 123,
      stopRequested: false,
    };
    mockNative.getActiveJob.mockResolvedValue(nativeJob);
    mockNative.getInitialOpenSession.mockResolvedValue('session-old');

    const store = new RaguBackgroundStore();
    await store.reattach();

    expect(store.activeJob).toMatchObject({
      jobId: 'job-existing',
      sessionId: 'session-old',
      status: 'running',
      stage: 'retrieving',
      reattached: true,
    });
    expect(store.pendingOpenSessionId).toBe('session-old');
    expect(store.consumePendingOpenSession()).toBe('session-old');
    expect(store.pendingOpenSessionId).toBeNull();
    expect(modelStore.setInferencing).toHaveBeenCalledWith(true);
    expect(raguStore.setChatStage).toHaveBeenCalledWith('retrieving');
  });

  it('reconciles a stop request that happened while JS was away', async () => {
    mockNative.getActiveJob.mockResolvedValue({
      jobId: 'job-stopped',
      sessionId: 'session-1',
      question: 'q',
      stopRequested: true,
    });

    const store = new RaguBackgroundStore();
    await store.reattach();

    expect(mockNative.stop).toHaveBeenCalled();
    expect(store.activeJob).toBeNull();
  });

  it('delivers notification-stop and open-session events', () => {
    const handlers: Record<string, (event?: any) => void> = {};
    removeSpy.mockImplementation(
      (name: string, handler: (event?: any) => void) => {
        handlers[name] = handler;
        return {remove: jest.fn()};
      },
    );
    const store = new RaguBackgroundStore();
    store.ensureInitialized();
    const job: RaguBackgroundJobState = {
      jobId: 'j1',
      sessionId: 'session-1',
      question: 'q',
      status: 'running',
      stage: null,
      sources: [],
      startedAt: 1,
      updatedAt: 1,
      reattached: true,
    };
    store.activeJob = job;

    handlers.RaguBackgroundOpenSession({sessionId: 'session-9'});
    expect(store.pendingOpenSessionId).toBe('session-9');

    handlers.RaguBackgroundStopRequested({jobId: 'j1'});
    expect(store.activeJob?.status).toBe('cancelling');
  });
});
