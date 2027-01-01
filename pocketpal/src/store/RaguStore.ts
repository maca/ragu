import AsyncStorage from '@react-native-async-storage/async-storage';
import {makeAutoObservable, runInAction} from 'mobx';
import {makePersistable} from 'mobx-persist-store';
import {
  isErrorWithCode,
  pick,
  types,
  errorCodes,
} from '@react-native-documents/picker';

import {modelStore} from './ModelStore';
import {RaguDocumentsServiceImpl, raguNative} from '../services/ragu';
import {
  documentsAccess,
  mapDocumentError,
  openSourceDocument,
  type RaguDocumentFolder,
  type RaguDocumentMatch,
  type RaguDocumentOpenResult,
  type RaguDocumentSource,
} from '../services/ragu/documents';
import {
  RAGU_CHAT_MODEL_ID,
  isRaguEmbeddingModel,
} from '../services/ragu/modelPreset';
import type {RaguSelection} from '../services/ragu';
import type {RaguQueryPlan} from '../services/ragu/queryPlanner';
import type {
  RaguIndexMetadata,
  RaguIndexStatus,
  RaguModelOption,
  RaguProgress,
  RaguSource,
} from '../screens/DocumentsScreen/types';
import {ModelOrigin, type Model} from '../utils/types';

export class RaguStore {
  indexStatus: RaguIndexStatus = {state: 'missing'};
  embeddingModelId?: string;
  chatModelId?: string;
  ragChatSessions: Record<string, boolean> = {};
  newChatRagEnabled = false;
  chatStage: RaguProgress['stage'] | null = null;
  documentFolderUri?: string;
  documentFolderName?: string;
  documentFolderError?: string;
  documentOpenError?: string;

  readonly service = new RaguDocumentsServiceImpl(() => this.selection());

  constructor() {
    makeAutoObservable(this);
    makePersistable(this, {
      name: 'RaguStore',
      properties: [
        'embeddingModelId',
        'chatModelId',
        'ragChatSessions',
        'newChatRagEnabled',
        'documentFolderUri',
        'documentFolderName',
      ],
      storage: AsyncStorage,
    });
  }

  isChatRagEnabled(sessionId?: string | null): boolean {
    return sessionId
      ? Boolean(this.ragChatSessions[sessionId])
      : this.newChatRagEnabled;
  }

  setChatRagEnabled(sessionId: string | null | undefined, enabled: boolean) {
    if (sessionId) {
      this.ragChatSessions = {...this.ragChatSessions, [sessionId]: enabled};
    } else {
      this.newChatRagEnabled = enabled;
    }
  }

  promoteNewChatRag(sessionId: string) {
    if (this.newChatRagEnabled) {
      this.ragChatSessions = {...this.ragChatSessions, [sessionId]: true};
      this.newChatRagEnabled = false;
    }
  }

  setChatStage(stage: RaguProgress['stage'] | null) {
    runInAction(() => {
      this.chatStage = stage;
    });
  }

  async retrieveForChat(
    question: string,
    onProgress?: (progress: RaguProgress) => void,
    planOverride?: RaguQueryPlan,
  ): Promise<RaguSource[]> {
    return this.service.retrieve(
      question,
      progress => {
        this.setChatStage(progress.stage);
        onProgress?.(progress);
      },
      planOverride,
    );
  }

  get downloadedModels(): Model[] {
    return modelStore.displayModels.filter(
      model => model.isDownloaded && model.origin !== ModelOrigin.REMOTE,
    );
  }

  get modelOptions(): RaguModelOption[] {
    return this.downloadedModels.map(model => ({
      id: model.id,
      label: model.name,
      detail: `${(model.size / 1_000_000_000).toFixed(2)} GB`,
    }));
  }

  get selectedEmbeddingModelId(): string {
    if (this.embeddingModelId) {
      return this.embeddingModelId;
    }
    const candidate = this.downloadedModels.find(isRaguEmbeddingModel);
    return candidate?.id ?? this.downloadedModels[0]?.id ?? '';
  }

  get selectedChatModelId(): string {
    const preferred = this.downloadedModels.find(
      model => model.id === RAGU_CHAT_MODEL_ID,
    );
    const conversational = this.downloadedModels.find(
      model => !isRaguEmbeddingModel(model),
    );
    return (
      this.chatModelId ??
      preferred?.id ??
      conversational?.id ??
      modelStore.activeModelId ??
      this.downloadedModels[0]?.id ??
      ''
    );
  }

  setEmbeddingModel(id: string): void {
    this.embeddingModelId = id;
  }

  setChatModel(id: string): void {
    this.chatModelId = id;
  }

  private selection(): RaguSelection {
    const embeddingModel = this.downloadedModels.find(
      model => model.id === this.selectedEmbeddingModelId,
    );
    const chatModel = this.downloadedModels.find(
      model => model.id === this.selectedChatModelId,
    );
    if (!embeddingModel || !chatModel) {
      throw new Error(
        'Add the 8B embedding model and a chat model in PocketPal Models',
      );
    }
    return {embeddingModel, chatModel};
  }

  async refreshMetadata(): Promise<void> {
    try {
      const metadata = await raguNative.metadata();
      runInAction(() => {
        this.indexStatus = {...this.indexStatus, state: 'ready', metadata};
      });
    } catch {
      runInAction(() => {
        this.indexStatus = {state: 'missing'};
      });
    }
  }

  async refreshDocumentFolder(): Promise<void> {
    try {
      const folder = await documentsAccess.currentFolder();
      runInAction(() => {
        this.documentFolderUri = folder?.uri;
        this.documentFolderName = folder?.name;
        this.documentFolderError = undefined;
      });
    } catch (error) {
      const mapped = mapDocumentError(error);
      runInAction(() => {
        this.documentFolderError = mapped.message;
      });
    }
  }

  async pickDocumentFolder(): Promise<RaguDocumentFolder | null> {
    try {
      const folder = await documentsAccess.pickFolder();
      runInAction(() => {
        this.documentFolderUri = folder?.uri;
        this.documentFolderName = folder?.name;
        this.documentFolderError = undefined;
      });
      return folder;
    } catch (error) {
      const mapped = mapDocumentError(error);
      runInAction(() => {
        this.documentFolderError = mapped.message;
      });
      throw mapped;
    }
  }

  async clearDocumentFolder(): Promise<void> {
    try {
      await documentsAccess.clearFolder();
      runInAction(() => {
        this.documentFolderUri = undefined;
        this.documentFolderName = undefined;
        this.documentFolderError = undefined;
      });
    } catch (error) {
      const mapped = mapDocumentError(error);
      runInAction(() => {
        this.documentFolderError = mapped.message;
      });
      throw mapped;
    }
  }

  async openDocument(
    source: RaguDocumentSource,
  ): Promise<RaguDocumentOpenResult> {
    const result = await openSourceDocument(source);
    runInAction(() => {
      this.documentOpenError = result.ok ? undefined : result.message;
    });
    return result;
  }

  async findDocuments(query: string, limit = 20): Promise<RaguDocumentMatch[]> {
    try {
      return await documentsAccess.find(query, limit);
    } catch (error) {
      const mapped = mapDocumentError(error);
      runInAction(() => {
        this.documentFolderError = mapped.message;
      });
      return [];
    }
  }

  async importIndex(): Promise<RaguIndexMetadata | void> {
    try {
      const [file] = await pick({type: [types.allFiles]});
      if (!file) {
        return;
      }
      const metadata = await raguNative.importIndex(file.uri);
      runInAction(() => {
        this.indexStatus = {
          state: 'ready',
          metadata,
          fileName: file.name ?? 'ragu-android.db',
        };
      });
      return metadata;
    } catch (error) {
      if (
        isErrorWithCode(error) &&
        error.code === errorCodes.OPERATION_CANCELED
      ) {
        return;
      }
      runInAction(() => {
        this.indexStatus = {
          state: 'error',
          message: error instanceof Error ? error.message : String(error),
        };
      });
      throw error;
    }
  }
}

export const raguStore = new RaguStore();
