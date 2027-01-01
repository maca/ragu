jest.mock('../../store/ChatSessionStore', () => {
  class FakeChatSessionStore {
    sessions: any[] = [
      {
        id: 'session-1',
        title: 'Chat',
        date: new Date().toISOString(),
        messages: [] as any[],
        completionSettings: {},
        settingsSource: 'custom',
        activePalId: undefined,
      },
    ];
    activeSessionId: string | null = 'session-1';
    counter = 0;
    agentUiState: any = {
      status: 'idle',
      pendingTalentNames: [],
      hitMaxTurns: false,
    };
    isGenerating = false;
    snapshots: any[] = [];

    get currentSessionMessages() {
      return (
        this.sessions.find(s => s.id === this.activeSessionId)?.messages ?? []
      );
    }

    private nextId(prefix: string) {
      this.counter += 1;
      return `${prefix}-${this.counter}`;
    }

    async addMessageToCurrentSession(message: any) {
      if (!message.id) {
        message.id = this.nextId('user');
      }
      const session = this.sessions.find(s => s.id === this.activeSessionId)!;
      session.messages.unshift(message);
    }

    async addMessageToSession(sessionId: string, message: any) {
      const session = this.sessions.find(s => s.id === sessionId);
      if (!session) {
        return;
      }
      if (!message.id) {
        message.id = this.nextId('msg');
      }
      session.messages.unshift(message);
    }

    async deleteMessageFromSession(sessionId: string, messageId: string) {
      const session = this.sessions.find(s => s.id === sessionId);
      if (session) {
        session.messages = session.messages.filter(m => m.id !== messageId);
      }
    }

    async updateMessage(id: string, sessionId: string, update: any) {
      const session = this.sessions.find(s => s.id === sessionId);
      const message = session?.messages.find((m: any) => m.id === id);
      if (!message) {
        return;
      }
      if (update.metadata) {
        message.metadata = {...(message.metadata ?? {}), ...update.metadata};
      }
      if (update.steps) {
        message.steps = update.steps;
      }
    }

    async pushAgentStep(id: string, sessionId: string, step: any) {
      const session = this.sessions.find(s => s.id === sessionId);
      const message = session?.messages.find((m: any) => m.id === id);
      if (message) {
        message.steps = [...(message.steps ?? []), step];
      }
    }

    updateActiveStepStreaming(id: string, sessionId: string, partial: any) {
      const session = this.sessions.find(s => s.id === sessionId);
      const message = session?.messages.find((m: any) => m.id === id);
      if (!message || !message.steps?.length) {
        return;
      }
      const last = message.steps.length - 1;
      message.steps[last] = {...message.steps[last], ...partial};
    }

    async finalizeActiveStep(id: string, sessionId: string) {
      const session = this.sessions.find(s => s.id === sessionId);
      const message = session?.messages.find((m: any) => m.id === id);
      if (message?.steps?.length) {
        const last = message.steps.length - 1;
        message.steps[last] = {...message.steps[last], partial: false};
      }
    }

    async appendToolCall() {}
    async appendToolOutcome() {}
    setAgentUiState(state: any) {
      this.agentUiState = state;
    }
    setToolCallTokenCount() {}
    recordCompletionSnapshot(snapshot: any) {
      this.snapshots.push(snapshot);
    }
    setIsGenerating(value: boolean) {
      this.isGenerating = value;
    }
    async resolveCompletionSettings() {
      return {};
    }
    getCurrentCompletionSettings() {
      return Promise.resolve({});
    }
  }
  return {chatSessionStore: new FakeChatSessionStore()};
});

jest.mock('../../store/ModelStore', () => ({
  modelStore: {
    activeModelId: 'chat-model',
    activeModel: {
      id: 'chat-model',
      name: 'Chat model',
      origin: 'local',
      completionSettings: {temperature: 0.1},
      stopWords: [],
    },
    activeModelCaps: {visionActive: false},
    activeContextSettings: undefined,
    contextInitParams: {n_ctx: 2048},
    contextId: 'ctx-1',
    context: undefined,
    isGenerationBusy: false,
    isContextLoading: false,
    selectModel: jest.fn(async () => undefined),
    disableAutoRelease: jest.fn(),
    enableAutoRelease: jest.fn(),
    setInferencing: jest.fn(),
    setIsStreaming: jest.fn(),
    acquireGeneration: jest.fn(),
  },
}));

jest.mock('../../store/RaguStore', () => ({
  raguStore: {
    promoteNewChatRag: jest.fn(),
    setChatStage: jest.fn(),
    retrieveForChat: jest.fn(async (_q: string, onProgress?: any) => {
      onProgress?.({stage: 'loading-embedder'});
      onProgress?.({stage: 'embedding'});
      onProgress?.({stage: 'retrieving'});
      return [];
    }),
  },
}));

jest.mock('../../store/PalStore', () => ({palStore: {pals: []}}));
jest.mock('../../store/ServerStore', () => ({serverStore: {}}));
jest.mock('../../store/UIStore', () => ({
  uiStore: {
    l10n: {
      chat: {
        completionFailed: 'Completion failed: ',
        modelNotLoaded: 'Model not loaded.',
        raguBackground: {stopped: 'Document answer stopped.'},
      },
    },
  },
}));

jest.mock('../../utils/keepAwake', () => ({
  acquireKeepAwake: jest.fn(() => jest.fn()),
}));

jest.mock('./service', () => ({
  fitPromptToContext: jest.fn(async (_question: string, sources: any[]) => ({
    prompt: {text: 'GROUNDED PROMPT', sources},
    estimatedTokens: 12,
    budget: 100,
  })),
}));

jest.mock('../talents', () => ({
  collectSystemPromptFragments: jest.fn(() => []),
  seedReadUrlAllowlist: jest.fn(),
  talentRegistry: {get: jest.fn()},
}));

function mockSource() {
  return {
    hash: 'hash-1',
    path: '/Documents/Renta.pdf',
    kind: 'document',
    page: 2,
    score: 0.9,
    route: 'L',
    text: 'Resultado: 1.234,56 EUR.',
  };
}

import {runRaguBackgroundTurn} from './backgroundTurn';

const {chatSessionStore: fakeChat} = require('../../store/ChatSessionStore');
const {modelStore: fakeModel} = require('../../store/ModelStore');
const {raguStore: fakeRagu} = require('../../store/RaguStore');

const source = mockSource();

describe('runRaguBackgroundTurn', () => {
  let lease: any;

  beforeEach(() => {
    jest.clearAllMocks();
    fakeChat.sessions[0].messages = [];
    fakeChat.activeSessionId = 'session-1';
    fakeChat.counter = 0;
    fakeChat.snapshots = [];
    fakeModel.isGenerationBusy = false;
    fakeModel.isContextLoading = false;
    fakeModel.context = undefined;
    fakeRagu.retrieveForChat.mockImplementation(
      async (_q: string, onProgress?: any) => {
        onProgress?.({stage: 'loading-embedder'});
        onProgress?.({stage: 'embedding'});
        onProgress?.({stage: 'retrieving'});
        return [source];
      },
    );
    lease = {
      engine: undefined,
      signal: new AbortController().signal,
      abort: jest.fn(),
      end: jest.fn(),
    };
    fakeModel.acquireGeneration.mockResolvedValue(lease);
  });

  it('retrieves, reloads chat sequentially, streams and persists the final answer', async () => {
    const calls: string[] = [];
    fakeRagu.retrieveForChat.mockImplementation(
      async (_q: string, onProgress?: any) => {
        calls.push('retrieve');
        onProgress?.({stage: 'loading-embedder'});
        onProgress?.({stage: 'embedding'});
        onProgress?.({stage: 'retrieving'});
        return [source];
      },
    );
    fakeModel.selectModel.mockImplementation(async () => {
      calls.push('select-chat');
    });
    lease.engine = {
      completion: jest.fn(async (_params: any, callback: any) => {
        calls.push('answer');
        callback?.({content: 'The total due is EUR 240.00 [1].'});
        return {
          text: 'The total due is EUR 240.00 [1].',
          content: 'The total due is EUR 240.00 [1].',
          tokens_evaluated: 20,
          tokens_predicted: 8,
          timings: {},
        };
      }),
      stopCompletion: jest.fn(async () => undefined),
    };

    const stages: string[] = [];
    const turns: string[] = [];
    const controller = new AbortController();
    const result = await runRaguBackgroundTurn({
      jobId: 'job-1',
      question: 'What is the total due?',
      signal: controller.signal,
      hooks: {
        onSession: () => undefined,
        onStage: stage => stages.push(stage),
        onTurnCreated: turnId => turns.push(turnId),
      },
    });

    expect(calls).toEqual(['retrieve', 'select-chat', 'answer']);
    expect(stages).toEqual([
      'loading-embedder',
      'loading-embedder',
      'embedding',
      'retrieving',
      'loading-chat',
      'answering',
    ]);
    expect(result.status).toBe('completed');
    expect(result.answer).toBe('The total due is EUR 240.00 [1].');
    expect(result.sources).toEqual([source]);
    expect(turns).toHaveLength(1);
    expect(fakeModel.disableAutoRelease).toHaveBeenCalledWith('ragu-chat');
    expect(fakeModel.enableAutoRelease).toHaveBeenCalledWith('ragu-chat');
    expect(fakeModel.setInferencing).toHaveBeenLastCalledWith(false);
    expect(fakeChat.isGenerating).toBe(false);

    const session = fakeChat.sessions[0];
    const assistant = session.messages.find(
      (m: any) => m.type === 'assistant_turn',
    );
    expect(assistant.steps[0].content).toBe('The total due is EUR 240.00 [1].');
    expect(assistant.metadata.raguSources).toEqual([
      expect.objectContaining({
        citation: 1,
        path: '/Documents/Renta.pdf',
        page: 2,
      }),
    ]);
    expect(assistant.metadata.copyable).toBe(true);
    expect(fakeChat.snapshots).toHaveLength(1);
    expect(
      session.messages.find((m: any) => m.type === 'text' && m.metadata?.ragu)
        .text,
    ).toBe('What is the total due?');
  });

  it('retrieves once more with a validator plan before creating the reply', async () => {
    fakeModel.context = {};
    const improved = {...source, hash: 'passport', text: 'Expiry: 06 08 2035'};
    const calls: string[] = [];
    fakeRagu.retrieveForChat.mockImplementation(
      async (_q: string, onProgress?: any, plan?: any) => {
        calls.push(plan ? 'retrieve-retry' : 'retrieve-original');
        return plan ? [improved] : [source];
      },
    );
    fakeModel.selectModel.mockImplementation(async () => {
      calls.push('select-chat');
    });
    lease.engine = {
      completion: jest.fn(async (params: any, callback: any) => {
        if (params.n_predict === 128) {
          calls.push('assess');
          return {
            text: '{"sufficient":false,"scope":"document","keywords":"pasaporte AND caducidad"}',
            content:
              '{"sufficient":false,"scope":"document","keywords":"pasaporte AND caducidad"}',
          };
        }
        calls.push('answer');
        callback?.({content: 'Su pasaporte expira el 06 08 2035 [1].'});
        return {
          text: 'Su pasaporte expira el 06 08 2035 [1].',
          content: 'Su pasaporte expira el 06 08 2035 [1].',
          tokens_evaluated: 20,
          tokens_predicted: 8,
          timings: {},
        };
      }),
      stopCompletion: jest.fn(async () => undefined),
    };
    const turns: string[] = [];
    const result = await runRaguBackgroundTurn({
      jobId: 'job-retry',
      question: 'Cuando expira mi pasaporto',
      signal: new AbortController().signal,
      hooks: {
        onSession: () => undefined,
        onStage: () => undefined,
        onTurnCreated: turnId => turns.push(turnId),
      },
    });
    expect(calls).toEqual([
      'retrieve-original',
      'select-chat',
      'assess',
      'retrieve-retry',
      'select-chat',
      'answer',
    ]);
    expect(fakeRagu.retrieveForChat).toHaveBeenCalledTimes(2);
    expect(fakeRagu.retrieveForChat.mock.calls[1][2]).toEqual({
      scope: 'document',
      keywords: 'pasaporte AND caducidad',
    });
    expect(result.status).toBe('completed');
    expect(result.sources).toEqual([improved]);
    expect(turns).toHaveLength(1);
    expect(
      fakeChat.sessions[0].messages.filter((m: any) => m.metadata?.ragu),
    ).toHaveLength(1);
  });

  it('aborts an in-flight answer and keeps partial content as interrupted', async () => {
    const leaseController = new AbortController();
    let resolveCompletion: ((value: any) => void) | undefined;
    const completion = new Promise(resolve => {
      resolveCompletion = resolve;
    });
    lease.signal = leaseController.signal;
    lease.abort = jest.fn(() => leaseController.abort());
    lease.engine = {
      completion: jest.fn(async (_params: any, callback: any) => {
        callback?.({content: 'Partial answer'});
        return completion;
      }),
      stopCompletion: jest.fn(async () => {
        resolveCompletion?.({
          text: 'Partial answer',
          content: 'Partial answer',
          interrupted: true,
          tokens_evaluated: 10,
          tokens_predicted: 2,
          timings: {},
        });
      }),
    };

    const controller = new AbortController();
    const pending = runRaguBackgroundTurn({
      jobId: 'job-3',
      question: 'Stop?',
      signal: controller.signal,
      hooks: {
        onSession: () => undefined,
        onStage: () => undefined,
        onTurnCreated: () => undefined,
      },
    });

    for (let i = 0; i < 20; i += 1) {
      const assistant = fakeChat.sessions[0].messages.find(
        (m: any) => m.type === 'assistant_turn',
      );
      if (assistant?.steps?.[0]?.content) {
        break;
      }
      await Promise.resolve();
    }
    controller.abort();
    const result = await pending;
    expect(result.status).toBe('cancelled');
    const session = fakeChat.sessions[0];
    const assistant = session.messages.find(
      (m: any) => m.type === 'assistant_turn',
    );
    expect(assistant.steps[0].content).toBe('Partial answer');
    expect(assistant.metadata.interrupted).toBe(true);
    expect(lease.engine.stopCompletion).toHaveBeenCalled();
  });

  it('writes a session-owned system error and removes the empty turn on failure', async () => {
    lease.engine = {
      completion: jest.fn(async () => {
        throw new Error('model exploded');
      }),
      stopCompletion: jest.fn(async () => undefined),
    };

    const result = await runRaguBackgroundTurn({
      jobId: 'job-2',
      question: 'Break?',
      signal: new AbortController().signal,
      hooks: {
        onSession: () => undefined,
        onStage: () => undefined,
        onTurnCreated: () => undefined,
      },
    });

    expect(result.status).toBe('failed');
    expect(result.error).toContain('model exploded');
    expect(result.errorRecorded).toBe(true);
    const session = fakeChat.sessions[0];
    expect(
      session.messages.find((m: any) => m.type === 'assistant_turn'),
    ).toBeUndefined();
    expect(
      session.messages.find(
        (m: any) => m.type === 'text' && m.metadata?.system === true,
      ).text,
    ).toContain('model exploded');
  });
});
