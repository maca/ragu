import {
  RAGU_CHAT_9B_MODEL_ID,
  RAGU_CHAT_9B_MODEL_SHA256,
  RAGU_CHAT_9B_MODEL_SIZE,
  RAGU_CHAT_MODEL_ID,
  RAGU_CHAT_MODEL_SHA256,
  RAGU_CHAT_MODEL_SIZE,
  RAGU_EMBEDDING_MODEL_ID,
  RAGU_EMBEDDING_MODEL_SHA256,
  RAGU_EMBEDDING_MODEL_SIZE,
  withRaguPresets,
} from '../modelPreset';

describe('Ragu model presets', () => {
  it('pins the embedding and chat downloads without duplication', () => {
    const models = withRaguPresets([]);
    expect(models).toHaveLength(3);
    const embedder = models.find(model => model.id === RAGU_EMBEDDING_MODEL_ID);
    const chat = models.find(model => model.id === RAGU_CHAT_MODEL_ID);
    expect(embedder?.role).toBe('embedding');
    expect(embedder?.expectedSha256).toBe(RAGU_EMBEDDING_MODEL_SHA256);
    expect(embedder?.size).toBe(RAGU_EMBEDDING_MODEL_SIZE);
    expect(embedder?.downloadUrl).toBe(
      'https://huggingface.co/Ganonook/Qwen3-VL-Embedding-8B-Q4_K_M-GGUF/resolve/main/qwen3-vl-embedding-8b-q4_k_m.gguf',
    );
    const chat9B = models.find(model => model.id === RAGU_CHAT_9B_MODEL_ID);
    expect(chat?.name).toBe('Qwen3.5 4B Q4_K_M');
    expect(chat?.expectedSha256).toBe(RAGU_CHAT_MODEL_SHA256);
    expect(chat?.size).toBe(RAGU_CHAT_MODEL_SIZE);
    expect(chat?.downloadUrl).toBe(
      'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf',
    );
    expect(chat9B?.name).toBe('Qwen3.5 9B Q3_K_XL');
    expect(chat9B?.expectedSha256).toBe(RAGU_CHAT_9B_MODEL_SHA256);
    expect(chat9B?.size).toBe(RAGU_CHAT_9B_MODEL_SIZE);
    expect(chat9B?.downloadUrl).toBe(
      'https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/main/Qwen3.5-9B-UD-Q3_K_XL.gguf',
    );
    expect(withRaguPresets(models)).toHaveLength(3);
  });
});
