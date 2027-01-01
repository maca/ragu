// Test-only embedding harness for the stock PocketPal llama.rn runtime.
//
// Loads the exact librnllama variant from the Nix-built PocketPal APK, sets the
// context parameters llama.rn uses for an embedding request (embedding=true,
// pooling_type=last, euclidean normalization), tokenizes the oMLX-compatible
// query prompt exactly as common_tokenize(..., add_special=add_bos,
// parse_special=true) does, and prints JSON.
#include "llama.h"

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dlfcn.h>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>

namespace {

using Clock = std::chrono::steady_clock;

struct LlamaApi {
    void (*backend_init)();
    void (*backend_free)();
    struct llama_model_params (*model_default_params)();
    struct llama_model *(*model_load_from_file)(const char *, struct llama_model_params);
    void (*model_free)(struct llama_model *);
    int32_t (*model_n_embd_out)(const struct llama_model *);
    int32_t (*model_n_embd)(const struct llama_model *);
    const struct llama_vocab *(*model_get_vocab)(const struct llama_model *);
    int32_t (*model_desc)(const struct llama_model *, char *, size_t);
    int32_t (*model_meta_val_str)(const struct llama_model *, const char *, char *, size_t);
    struct llama_context_params (*context_default_params)();
    struct llama_context *(*init_from_model)(struct llama_model *, struct llama_context_params);
    void (*free_ctx)(struct llama_context *);
    enum llama_pooling_type (*pooling_type)(const struct llama_context *);
    int32_t (*tokenize)(const struct llama_vocab *, const char *, int32_t, llama_token *, int32_t, bool, bool);
    struct llama_batch (*batch_get_one)(llama_token *, int32_t);
    int32_t (*decode)(struct llama_context *, struct llama_batch);
    float *(*get_embeddings_seq)(struct llama_context *, llama_seq_id);
    llama_memory_t (*get_memory)(struct llama_context *);
    void (*memory_clear)(llama_memory_t, bool);
    void (*set_embeddings)(struct llama_context *, bool);
    void (*log_set)(ggml_log_callback, void *);

    template <typename T>
    void load(void *handle, const char *name, T &slot) {
        slot = reinterpret_cast<T>(dlsym(handle, name));
        if (!slot) {
            std::fprintf(stderr, "missing symbol: %s (%s)\n", name, dlerror());
            std::exit(2);
        }
    }
};

void quiet_log(enum ggml_log_level, const char *, void *) {}

long long kb_field(const char *path, const char *key) {
    std::ifstream in(path);
    std::string line;
    const std::string prefix = std::string(key) + ":";
    while (std::getline(in, line)) {
        if (line.rfind(prefix, 0) == 0) {
            std::istringstream rest(line.substr(prefix.size()));
            long long value = 0;
            rest >> value;
            return value;
        }
    }
    return -1;
}

std::string json_escape(const std::string &text) {
    std::string out;
    for (unsigned char c : text) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out += static_cast<char>(c);
                }
        }
    }
    return out;
}

std::string file_text(const char *path) {
    std::ifstream in(path, std::ios::binary);
    if (!in) {
        std::fprintf(stderr, "cannot read %s\n", path);
        std::exit(2);
    }
    std::ostringstream out;
    out << in.rdbuf();
    return out.str();
}

void print_embedding(FILE *out, const std::vector<float> &values) {
    std::fputc('[', out);
    for (size_t i = 0; i < values.size(); ++i) {
        if (i) std::fputc(',', out);
        std::fprintf(out, "%.9g", values[i]);
    }
    std::fputc(']', out);
}

} // namespace

int main(int argc, char **argv) {
    if (argc < 5) {
        std::fprintf(stderr, "usage: %s LIB MODEL PROMPTS OUTPUT [threads=4] [n_ctx=512] [n_batch=512]\n", argv[0]);
        return 2;
    }
    const char *lib_path = argv[1];
    const char *model_path = argv[2];
    const char *prompts_path = argv[3];
    const char *output_path = argv[4];
    const int threads = argc > 5 ? std::atoi(argv[5]) : 4;
    const int n_ctx = argc > 6 ? std::atoi(argv[6]) : 512;
    const int n_batch = argc > 7 ? std::atoi(argv[7]) : 512;

    void *handle = dlopen(lib_path, RTLD_NOW | RTLD_LOCAL);
    if (!handle) {
        std::fprintf(stderr, "dlopen failed: %s\n", dlerror());
        return 2;
    }
    LlamaApi api{};
    api.load(handle, "llama_backend_init", api.backend_init);
    api.load(handle, "llama_backend_free", api.backend_free);
    api.load(handle, "llama_model_default_params", api.model_default_params);
    api.load(handle, "llama_model_load_from_file", api.model_load_from_file);
    api.load(handle, "llama_model_free", api.model_free);
    api.load(handle, "llama_model_n_embd_out", api.model_n_embd_out);
    api.load(handle, "llama_model_n_embd", api.model_n_embd);
    api.load(handle, "llama_model_get_vocab", api.model_get_vocab);
    api.load(handle, "llama_model_desc", api.model_desc);
    api.load(handle, "llama_model_meta_val_str", api.model_meta_val_str);
    api.load(handle, "llama_context_default_params", api.context_default_params);
    api.load(handle, "llama_init_from_model", api.init_from_model);
    api.load(handle, "llama_free", api.free_ctx);
    api.load(handle, "llama_pooling_type", api.pooling_type);
    api.load(handle, "llama_tokenize", api.tokenize);
    api.load(handle, "llama_batch_get_one", api.batch_get_one);
    api.load(handle, "llama_decode", api.decode);
    api.load(handle, "llama_get_embeddings_seq", api.get_embeddings_seq);
    api.load(handle, "llama_get_memory", api.get_memory);
    api.load(handle, "llama_memory_clear", api.memory_clear);
    api.load(handle, "llama_set_embeddings", api.set_embeddings);
    api.load(handle, "llama_log_set", api.log_set);

    api.log_set(quiet_log, nullptr);
    api.backend_init();

    std::vector<std::string> prompts;
    {
        std::ifstream in(prompts_path, std::ios::binary);
        if (!in) {
            std::fprintf(stderr, "cannot read %s\n", prompts_path);
            return 2;
        }
        std::string record;
        while (std::getline(in, record, '\0')) {
            if (!record.empty()) prompts.push_back(record);
        }
    }

    const auto t_start = Clock::now();
    auto model_params = api.model_default_params();
    model_params.n_gpu_layers = 0;
    const char *no_extra = std::getenv("NO_EXTRA_BUFTS");
    const bool no_extra_bufts = no_extra && std::strcmp(no_extra, "0") != 0;
    model_params.use_extra_bufts = !no_extra_bufts;
    struct llama_model *model = api.model_load_from_file(model_path, model_params);
    if (!model) {
        std::fprintf(stderr, "model load failed: %s\n", model_path);
        return 3;
    }
    const int32_t n_embd_out = api.model_n_embd_out(model);
    const int32_t n_embd_in = api.model_n_embd(model);
    const struct llama_vocab *vocab = api.model_get_vocab(model);

    char desc[256] = {0};
    api.model_desc(model, desc, sizeof(desc));
    char arch[128] = {0};
    api.model_meta_val_str(model, "general.architecture", arch, sizeof(arch));
    char pool_kv[128] = {0};
    api.model_meta_val_str(model, "qwen3vl.pooling_type", pool_kv, sizeof(pool_kv));
    char add_bos_kv[128] = {0};
    api.model_meta_val_str(model, "tokenizer.ggml.add_bos_token", add_bos_kv, sizeof(add_bos_kv));

    auto ctx_params = api.context_default_params();
    ctx_params.n_ctx = static_cast<uint32_t>(n_ctx);
    ctx_params.n_batch = static_cast<uint32_t>(n_batch);
    ctx_params.n_ubatch = ctx_params.n_batch; // llama.rn: embedding sets n_ubatch = n_batch
    ctx_params.n_seq_max = 1;
    ctx_params.n_threads = threads;
    ctx_params.n_threads_batch = threads;
    ctx_params.embeddings = true;
    ctx_params.pooling_type = LLAMA_POOLING_TYPE_LAST; // llama.rn pooling_type: 'last' -> 3

    struct llama_context *ctx = api.init_from_model(model, ctx_params);
    if (!ctx) {
        std::fprintf(stderr, "context creation failed\n");
        return 3;
    }
    api.set_embeddings(ctx, true);
    const auto t_loaded = Clock::now();
    const double load_ms = std::chrono::duration<double, std::milli>(t_loaded - t_start).count();
    const long long rss_after_load = kb_field("/proc/self/status", "VmRSS");
    const long long hwm_after_load = kb_field("/proc/self/status", "VmHWM");

    struct Result {
        std::string prompt;
        int32_t tokens = 0;
        std::vector<int32_t> token_ids;
        double cold_ms = 0;
        double warm_ms = 0;
        double norm = 0;
        std::vector<float> embedding;
        bool deterministic = false;
    };
    std::vector<Result> results;
    results.reserve(prompts.size());

    auto embed_one = [&](const std::string &text, std::vector<float> &out, int32_t &count,
                         std::vector<int32_t> *token_ids) -> double {
        api.memory_clear(api.get_memory(ctx), true);
        std::vector<llama_token> tokens(text.size() * 2 + 256);
        int32_t n = api.tokenize(vocab, text.data(), static_cast<int32_t>(text.size()),
                                 tokens.data(), static_cast<int32_t>(tokens.size()),
                                 /*add_special=*/false, /*parse_special=*/true);
        if (n < 0) {
            tokens.resize(static_cast<size_t>(-n) + 16);
            n = api.tokenize(vocab, text.data(), static_cast<int32_t>(text.size()),
                             tokens.data(), static_cast<int32_t>(tokens.size()),
                             /*add_special=*/false, /*parse_special=*/true);
        }
        if (n <= 0) {
            std::fprintf(stderr, "tokenization failed (%d)\n", n);
            std::exit(4);
        }
        count = n;
        tokens.resize(static_cast<size_t>(n));
        if (token_ids) token_ids->assign(tokens.begin(), tokens.end());
        const auto t0 = Clock::now();
        struct llama_batch batch = api.batch_get_one(tokens.data(), n);
        const int32_t rc = api.decode(ctx, batch);
        if (rc != 0) {
            std::fprintf(stderr, "decode failed (%d)\n", rc);
            std::exit(4);
        }
        const float *raw = api.get_embeddings_seq(ctx, 0);
        if (!raw) {
            std::fprintf(stderr, "no embeddings returned\n");
            std::exit(4);
        }
        std::vector<float> pooled(raw, raw + n_embd_out);
        // llama.rn common_embd_normalize(..., 2): Euclidean normalisation.
        double sum = 0.0;
        for (float v : pooled) sum += v * v;
        sum = std::sqrt(sum);
        const float factor = sum > 0.0 ? static_cast<float>(1.0 / sum) : 0.0f;
        out.resize(pooled.size());
        for (size_t i = 0; i < pooled.size(); ++i) out[i] = pooled[i] * factor;
        const auto t1 = Clock::now();
        return std::chrono::duration<double, std::milli>(t1 - t0).count();
    };

    for (const std::string &prompt : prompts) {
        Result r;
        r.prompt = prompt;
        r.cold_ms = embed_one(prompt, r.embedding, r.tokens, &r.token_ids);
        std::vector<float> warm;
        std::vector<int32_t> warm_token_ids;
        int32_t warm_tokens = 0;
        r.warm_ms = embed_one(prompt, warm, warm_tokens, &warm_token_ids);
        r.deterministic = warm_tokens == r.tokens && warm_token_ids == r.token_ids && warm == r.embedding;
        double norm2 = 0.0;
        for (float v : r.embedding) norm2 += static_cast<double>(v) * v;
        r.norm = std::sqrt(norm2);
        results.push_back(std::move(r));
    }

    const long long rss_end = kb_field("/proc/self/status", "VmRSS");
    const long long hwm_end = kb_field("/proc/self/status", "VmHWM");
    const long long pss = kb_field("/proc/self/smaps_rollup", "Pss");
    const long long private_dirty = kb_field("/proc/self/smaps_rollup", "Private_Dirty");

    FILE *out = std::fopen(output_path, "wb");
    if (!out) {
        std::fprintf(stderr, "cannot write %s\n", output_path);
        return 2;
    }
    std::fprintf(out, "{\n");
    std::fprintf(out, "  \"lib\": \"%s\",\n", json_escape(lib_path).c_str());
    std::fprintf(out, "  \"model\": \"%s\",\n", json_escape(model_path).c_str());
    std::fprintf(out, "  \"model_desc\": \"%s\",\n", json_escape(desc).c_str());
    std::fprintf(out, "  \"architecture\": \"%s\",\n", json_escape(arch).c_str());
    std::fprintf(out, "  \"pooling_kv\": \"%s\",\n", json_escape(pool_kv).c_str());
    std::fprintf(out, "  \"add_bos_kv\": \"%s\",\n", json_escape(add_bos_kv).c_str());
    std::fprintf(out, "  \"pooling_type\": %d,\n", static_cast<int>(api.pooling_type(ctx)));
    std::fprintf(out, "  \"dimensions\": %d,\n", n_embd_out);
    std::fprintf(out, "  \"n_embd_in\": %d,\n", n_embd_in);
    std::fprintf(out, "  \"n_ctx\": %d,\n", n_ctx);
    std::fprintf(out, "  \"n_batch\": %d,\n", n_batch);
    std::fprintf(out, "  \"threads\": %d,\n", threads);
    std::fprintf(out, "  \"no_extra_bufts\": %s,\n", no_extra_bufts ? "true" : "false");
    std::fprintf(out, "  \"load_ms\": %.3f,\n", load_ms);
    std::fprintf(out, "  \"rss_after_load_kb\": %lld,\n", rss_after_load);
    std::fprintf(out, "  \"hwm_after_load_kb\": %lld,\n", hwm_after_load);
    std::fprintf(out, "  \"rss_end_kb\": %lld,\n", rss_end);
    std::fprintf(out, "  \"hwm_end_kb\": %lld,\n", hwm_end);
    std::fprintf(out, "  \"pss_kb\": %lld,\n", pss);
    std::fprintf(out, "  \"private_dirty_kb\": %lld,\n", private_dirty);
    std::fprintf(out, "  \"results\": [\n");
    for (size_t i = 0; i < results.size(); ++i) {
        const Result &r = results[i];
        std::fprintf(out, "    {\n");
        std::fprintf(out, "      \"prompt\": \"%s\",\n", json_escape(r.prompt).c_str());
        std::fprintf(out, "      \"tokens\": %d,\n", r.tokens);
        std::fprintf(out, "      \"token_ids\": [");
        for (size_t j = 0; j < r.token_ids.size(); ++j) {
            std::fprintf(out, "%s%d", j ? "," : "", r.token_ids[j]);
        }
        std::fprintf(out, "],\n");
        std::fprintf(out, "      \"cold_ms\": %.3f,\n", r.cold_ms);
        std::fprintf(out, "      \"warm_ms\": %.3f,\n", r.warm_ms);
        std::fprintf(out, "      \"norm\": %.9g,\n", r.norm);
        std::fprintf(out, "      \"deterministic\": %s,\n", r.deterministic ? "true" : "false");
        std::fprintf(out, "      \"embedding\": ");
        print_embedding(out, r.embedding);
        std::fprintf(out, "\n    }%s\n", i + 1 < results.size() ? "," : "");
    }
    std::fprintf(out, "  ]\n}\n");
    std::fclose(out);

    api.free_ctx(ctx);
    api.model_free(model);
    api.backend_free();
    dlclose(handle);
    return 0;
}
