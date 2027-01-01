import * as RNFS from '@dr.pogodin/react-native-fs';
import type {HuggingFaceModel, Model, ModelFile} from '../../utils/types';
import {hfAsModel} from '../../utils';
import {raguNative} from './native';

export async function hashRaguModelFile(path: string): Promise<string> {
  const native = await raguNative.optionalSha256File(path);
  return (native ?? (await RNFS.hash(path, 'sha256'))).toLowerCase();
}

export const RAGU_EMBEDDING_MODEL_REPO =
  'Ganonook/Qwen3-VL-Embedding-8B-Q4_K_M-GGUF';
export const RAGU_EMBEDDING_MODEL_FILENAME =
  'qwen3-vl-embedding-8b-q4_k_m.gguf';
export const RAGU_EMBEDDING_MODEL_ID = `${RAGU_EMBEDDING_MODEL_REPO}/${RAGU_EMBEDDING_MODEL_FILENAME}`;
export const RAGU_EMBEDDING_MODEL_SHA256 =
  'c7da0ece3616c62f0233f91d67429d95a2e87f2d19b3ff97c0f72f68ed002d40';
export const RAGU_EMBEDDING_MODEL_SIZE = 4677719360;

export const RAGU_CHAT_MODEL_REPO = 'unsloth/Qwen3.5-4B-GGUF';
export const RAGU_CHAT_MODEL_FILENAME = 'Qwen3.5-4B-Q4_K_M.gguf';
export const RAGU_CHAT_MODEL_ID = `${RAGU_CHAT_MODEL_REPO}/${RAGU_CHAT_MODEL_FILENAME}`;
export const RAGU_CHAT_MODEL_SHA256 =
  '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4';
export const RAGU_CHAT_MODEL_SIZE = 2740937888;

export const RAGU_CHAT_9B_MODEL_REPO = 'unsloth/Qwen3.5-9B-GGUF';
export const RAGU_CHAT_9B_MODEL_FILENAME = 'Qwen3.5-9B-UD-Q3_K_XL.gguf';
export const RAGU_CHAT_9B_MODEL_ID = `${RAGU_CHAT_9B_MODEL_REPO}/${RAGU_CHAT_9B_MODEL_FILENAME}`;
export const RAGU_CHAT_9B_MODEL_SHA256 =
  'aae0879e1be99ce93f0d56217f8185a399e25ad68a8ebbc095f362706283062f';
export const RAGU_CHAT_9B_MODEL_SIZE = 5053834464;

export function isRaguEmbeddingModel(model: Model): boolean {
  return model.role === 'embedding' || model.id === RAGU_EMBEDDING_MODEL_ID;
}

function presetFor(
  repo: string,
  filename: string,
  size: number,
  params: number,
): Model {
  const hfModel = {
    id: repo,
    author: repo.split('/')[0],
    specs: {gguf: {total: params}},
    siblings: [],
  } as unknown as HuggingFaceModel;
  const modelFile: ModelFile = {
    rfilename: filename,
    url: `https://huggingface.co/${repo}/resolve/main/${filename}`,
    size,
  };
  return hfAsModel(hfModel, modelFile);
}

function mergePreset(
  models: Model[],
  id: string,
  preset: Model,
  fields: Partial<Model>,
): Model[] {
  let found = false;
  const merged = models.map(model => {
    if (model.id !== id) {
      return model;
    }
    found = true;
    return {...model, ...fields};
  });
  return found
    ? merged
    : [...merged, {...preset, ...fields, isRulePreset: true}];
}

export function withRaguPresets(models: Model[]): Model[] {
  const withEmbedding = mergePreset(
    models,
    RAGU_EMBEDDING_MODEL_ID,
    presetFor(
      RAGU_EMBEDDING_MODEL_REPO,
      RAGU_EMBEDDING_MODEL_FILENAME,
      RAGU_EMBEDDING_MODEL_SIZE,
      8100000000,
    ),
    {
      name: 'Qwen3-VL-Embedding-8B Q4_K_M',
      role: 'embedding',
      expectedSha256: RAGU_EMBEDDING_MODEL_SHA256,
    },
  );
  const withChat = mergePreset(
    withEmbedding,
    RAGU_CHAT_MODEL_ID,
    presetFor(
      RAGU_CHAT_MODEL_REPO,
      RAGU_CHAT_MODEL_FILENAME,
      RAGU_CHAT_MODEL_SIZE,
      4205751296,
    ),
    {
      name: 'Qwen3.5 4B Q4_K_M',
      expectedSha256: RAGU_CHAT_MODEL_SHA256,
    },
  );
  return mergePreset(
    withChat,
    RAGU_CHAT_9B_MODEL_ID,
    presetFor(
      RAGU_CHAT_9B_MODEL_REPO,
      RAGU_CHAT_9B_MODEL_FILENAME,
      RAGU_CHAT_9B_MODEL_SIZE,
      9000000000,
    ),
    {
      name: 'Qwen3.5 9B Q3_K_XL',
      expectedSha256: RAGU_CHAT_9B_MODEL_SHA256,
    },
  );
}

export const withRaguEmbeddingPreset = withRaguPresets;
