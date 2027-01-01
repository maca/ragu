import {NativeModules} from 'react-native';
import type {
  RaguIndexMetadata,
  RaguSource,
} from '../../screens/DocumentsScreen/types';

interface RaguNativeModule {
  importIndex(uri: string): Promise<RaguIndexMetadata>;
  metadata(): Promise<RaguIndexMetadata>;
  search(
    vector: number[],
    options?: {scope?: string; documents?: number; pages?: number},
  ): Promise<RaguSource[]>;
  find(query: string, options?: {limit?: number}): Promise<RaguSource[]>;
  sha256File(path: string): Promise<string>;
  close(): Promise<boolean>;
}

const module = NativeModules.RaguModule as RaguNativeModule | undefined;

function required(): RaguNativeModule {
  if (!module) {
    throw new Error(
      'Ragu native module is unavailable in this PocketPal build',
    );
  }
  return module;
}

export const raguNative = {
  importIndex: (uri: string) => required().importIndex(uri),
  metadata: () => required().metadata(),
  search: (
    vector: Float32Array,
    scope: 'all' | 'balanced' | 'document' | 'mail' = 'balanced',
  ): Promise<RaguSource[]> =>
    required().search(Array.from(vector), {
      scope,
      documents: 20,
      pages: 80,
    }),
  find: (query: string, limit = 8): Promise<RaguSource[]> =>
    required().find(query, {limit}),
  sha256File: (path: string) => required().sha256File(path),
  close: () => required().close(),
  optionalSha256File: async (path: string): Promise<string | undefined> => {
    if (!module?.sha256File) {
      return undefined;
    }
    return module.sha256File(path);
  },
};
