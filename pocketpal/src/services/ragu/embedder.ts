import {initLlama, type LlamaContext} from 'llama.rn';
import {formatRaguQuery} from './queryFormat';

export class RaguEmbedder {
  private constructor(private readonly context: LlamaContext) {}

  static async load(modelPath: string): Promise<RaguEmbedder> {
    const context = await initLlama({
      model: modelPath,
      embedding: true,
      pooling_type: 'last',
      embd_normalize: 2,
      n_ctx: 512,
      n_batch: 512,
      n_ubatch: 512,
      n_parallel: 1,
      n_threads: 8,
      n_gpu_layers: 0,
      no_extra_bufts: true,
    });
    return new RaguEmbedder(context);
  }

  async embed(question: string): Promise<Float32Array> {
    const result = await this.context.embedding(formatRaguQuery(question));
    const vector = Float32Array.from(result.embedding);
    if (vector.length !== 4096) {
      throw new Error(
        `Expected 4096 embedding dimensions, got ${vector.length}`,
      );
    }
    return vector;
  }

  async release(): Promise<void> {
    await this.context.release();
  }
}
