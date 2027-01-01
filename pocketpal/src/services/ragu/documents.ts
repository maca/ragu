import {NativeModules} from 'react-native';
import {
  errorCodes,
  isErrorWithCode,
  pickDirectory,
} from '@react-native-documents/picker';

export type RaguSourceKind = 'document' | 'attachment' | 'mail';

export interface RaguDocumentFolder {
  uri: string;
  name: string;
}

export interface RaguResolvedDocument {
  path: string;
  relativePath: string;
  name: string;
  uri: string;
  mimeType: string;
}

export interface RaguDocumentMatch {
  path: string;
  relativePath?: string;
  name: string;
  resolved: boolean;
  uri?: string;
  mimeType?: string;
}

export interface RaguDocumentSource {
  path: string;
  kind?: RaguSourceKind;
}

export type RaguDocumentErrorCode =
  | 'no-folder'
  | 'no-index'
  | 'not-found'
  | 'not-a-file'
  | 'folder-permission'
  | 'open-failed'
  | 'native-unavailable'
  | 'unknown';

export class RaguDocumentError extends Error {
  constructor(
    readonly code: RaguDocumentErrorCode,
    message: string,
    readonly reason?: unknown,
  ) {
    super(message);
    this.name = 'RaguDocumentError';
  }
}

export interface RaguDocumentOpenResult {
  ok: boolean;
  document?: RaguResolvedDocument;
  code?: RaguDocumentErrorCode;
  message?: string;
}

interface RaguDocumentNativeModule {
  getDocumentTree(): Promise<RaguDocumentFolder | null>;
  setDocumentTree(uri: string): Promise<RaguDocumentFolder>;
  clearDocumentTree(): Promise<boolean>;
  pickDocumentTree(): Promise<RaguDocumentFolder | null>;
  resolveDocument(path: string): Promise<RaguResolvedDocument>;
  openDocument(path: string): Promise<RaguResolvedDocument>;
  findDocuments(
    query: string,
    options?: {limit?: number},
  ): Promise<RaguDocumentMatch[]>;
}

export interface RaguDocumentsAccessDependencies {
  native?: Partial<RaguDocumentNativeModule>;
  pickDirectory?: () => Promise<{uri: string} | null>;
  isCanceled?: (error: unknown) => boolean;
}

function nativeModule(): Partial<RaguDocumentNativeModule> | undefined {
  return (NativeModules as {RaguModule?: Partial<RaguDocumentNativeModule>})
    .RaguModule;
}

const defaultDependencies: Required<
  Pick<RaguDocumentsAccessDependencies, 'pickDirectory' | 'isCanceled'>
> = {
  pickDirectory: () => pickDirectory({requestLongTermAccess: true}),
  isCanceled: error =>
    isErrorWithCode(error) && error.code === errorCodes.OPERATION_CANCELED,
};

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : String(error || '');
}

export function mapDocumentError(error: unknown): RaguDocumentError {
  if (error instanceof RaguDocumentError) {
    return error;
  }
  const code = (error as {code?: string} | undefined)?.code;
  const message = errorMessage(error);
  switch (code) {
    case 'RAGU_SAF_NO_FOLDER':
      return new RaguDocumentError(
        'no-folder',
        message || 'Choose the folder containing your documents first.',
        error,
      );
    case 'RAGU_SAF_NO_INDEX':
      return new RaguDocumentError(
        'no-index',
        message || 'Import the document index first.',
        error,
      );
    case 'RAGU_SAF_NOT_FOUND':
      return new RaguDocumentError(
        'not-found',
        message || 'The original document was not found in the selected folder.',
        error,
      );
    case 'RAGU_SAF_NOT_A_FILE':
      return new RaguDocumentError(
        'not-a-file',
        message || 'Only original filed documents can be opened.',
        error,
      );
    case 'RAGU_SAF_TREE_ERROR':
      return new RaguDocumentError(
        'folder-permission',
        message || 'Cannot access the selected document folder.',
        error,
      );
    case 'RAGU_SAF_OPEN_FAILED':
      return new RaguDocumentError(
        'open-failed',
        message || 'No app on this device can open this document.',
        error,
      );
    default:
      return new RaguDocumentError(
        'unknown',
        message || 'Could not open the original document.',
        error,
      );
  }
}

export function canOpenSource(source: RaguDocumentSource): boolean {
  return (
    source.kind !== 'mail' &&
    !source.path.includes('#') &&
    source.path.trim().length > 0
  );
}

export class RaguDocumentsAccess {
  private readonly pick: () => Promise<{uri: string} | null>;
  private readonly isCanceled: (error: unknown) => boolean;

  constructor(
    private readonly dependencies: RaguDocumentsAccessDependencies = {},
  ) {
    this.pick = dependencies.pickDirectory ?? defaultDependencies.pickDirectory;
    this.isCanceled =
      dependencies.isCanceled ?? defaultDependencies.isCanceled;
  }

  private module(): Partial<RaguDocumentNativeModule> | undefined {
    return this.dependencies.native ?? nativeModule();
  }

  private method<K extends keyof RaguDocumentNativeModule>(
    name: K,
  ): RaguDocumentNativeModule[K] {
    const module = this.module();
    const method = module?.[name];
    if (typeof method !== 'function') {
      throw new RaguDocumentError(
        'native-unavailable',
        'Document access is unavailable in this PocketPal build.',
      );
    }
    return method.bind(module) as RaguDocumentNativeModule[K];
  }

  async pickFolder(): Promise<RaguDocumentFolder | null> {
    try {
      const picked = await this.pick();
      if (!picked?.uri) {
        return null;
      }
      const setDocumentTree = this.method('setDocumentTree');
      const folder = await setDocumentTree(picked.uri);
      if (!folder?.uri) {
        throw new RaguDocumentError(
          'folder-permission',
          'Could not keep access to the selected folder.',
        );
      }
      return folder;
    } catch (error) {
      if (this.isCanceled(error)) {
        return null;
      }
      throw mapDocumentError(error);
    }
  }

  async currentFolder(): Promise<RaguDocumentFolder | null> {
    const module = this.module();
    const getDocumentTree = module?.getDocumentTree;
    if (typeof getDocumentTree !== 'function') {
      return null;
    }
    try {
      return await getDocumentTree.bind(module)();
    } catch (error) {
      throw mapDocumentError(error);
    }
  }

  async clearFolder(): Promise<void> {
    const module = this.module();
    const clearDocumentTree = module?.clearDocumentTree;
    if (typeof clearDocumentTree !== 'function') {
      return;
    }
    try {
      await clearDocumentTree.bind(module)();
    } catch (error) {
      throw mapDocumentError(error);
    }
  }

  async resolve(path: string): Promise<RaguResolvedDocument> {
    const resolveDocument = this.method('resolveDocument');
    try {
      return await resolveDocument(path);
    } catch (error) {
      throw mapDocumentError(error);
    }
  }

  async open(path: string): Promise<RaguResolvedDocument> {
    const openDocument = this.method('openDocument');
    try {
      return await openDocument(path);
    } catch (error) {
      throw mapDocumentError(error);
    }
  }

  async find(query: string, limit = 20): Promise<RaguDocumentMatch[]> {
    const findDocuments = this.method('findDocuments');
    try {
      return await findDocuments(query, {limit});
    } catch (error) {
      throw mapDocumentError(error);
    }
  }
}

export const documentsAccess = new RaguDocumentsAccess();

export async function openSourceDocument(
  source: RaguDocumentSource,
  dependencies?: RaguDocumentsAccessDependencies,
): Promise<RaguDocumentOpenResult> {
  if (!canOpenSource(source)) {
    return {
      ok: false,
      code: 'not-a-file',
      message: 'Only original filed documents can be opened.',
    };
  }
  const access = dependencies
    ? new RaguDocumentsAccess(dependencies)
    : documentsAccess;
  try {
    const document = await access.open(source.path);
    return {ok: true, document};
  } catch (error) {
    const mapped = mapDocumentError(error);
    return {ok: false, code: mapped.code, message: mapped.message};
  }
}
