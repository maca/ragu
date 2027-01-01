// Test-only generation harness for the exact llama.rn library shipped in the APK.
// Input is NUL-separated user messages; each is formatted with the model's own
// chat template and decoded greedily so model comparisons are deterministic.
#include "llama.h"

#include <algorithm>
#include <chrono>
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

struct Api {
    void (*backend_init)();
    void (*backend_free)();
    llama_model_params (*model_default_params)();
    llama_model *(*model_load)(const char *, llama_model_params);
    void (*model_free)(llama_model *);
    const llama_vocab *(*model_vocab)(const llama_model *);
    const char *(*model_template)(const llama_model *, const char *);
    int32_t (*model_desc)(const llama_model *, char *, size_t);
    llama_context_params (*context_default_params)();
    llama_context *(*context_init)(llama_model *, llama_context_params);
    void (*context_free)(llama_context *);
    llama_memory_t (*memory)(llama_context *);
    void (*memory_clear)(llama_memory_t, bool);
    int32_t (*tokenize)(const llama_vocab *, const char *, int32_t, llama_token *, int32_t, bool, bool);
    bool (*add_bos)(const llama_vocab *);
    int32_t (*vocab_size)(const llama_vocab *);
    bool (*is_eog)(const llama_vocab *, llama_token);
    int32_t (*piece)(const llama_vocab *, llama_token, char *, int32_t, int32_t, bool);
    llama_batch (*batch_one)(llama_token *, int32_t);
    int32_t (*decode)(llama_context *, llama_batch);
    float *(*logits)(llama_context *, int32_t);
    int32_t (*chat_template)(const char *, const llama_chat_message *, size_t, bool, char *, int32_t);
    void (*log_set)(ggml_log_callback, void *);

    template <typename T> void load(void *handle, const char *name, T &slot) {
        slot = reinterpret_cast<T>(dlsym(handle, name));
        if (!slot) {
            std::fprintf(stderr, "missing symbol: %s (%s)\n", name, dlerror());
            std::exit(2);
        }
    }
};

void quiet_log(ggml_log_level, const char *, void *) {}

std::string escape(const std::string &text) {
    std::string out;
    char buf[8];
    for (unsigned char c : text) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else out += static_cast<char>(c);
        }
    }
    return out;
}

long long kb_field(const char *path, const char *key) {
    std::ifstream in(path);
    std::string line;
    const std::string prefix = std::string(key) + ":";
    while (std::getline(in, line)) {
        if (line.rfind(prefix, 0) == 0) {
            std::istringstream rest(line.substr(prefix.size()));
            long long value = -1;
            rest >> value;
            return value;
        }
    }
    return -1;
}

double milliseconds(Clock::time_point start, Clock::time_point end) {
    return std::chrono::duration<double, std::milli>(end - start).count();
}
} // namespace

int main(int argc, char **argv) {
    if (argc < 5) {
        std::fprintf(stderr, "usage: %s LIB MODEL PROMPTS OUTPUT [threads=8] [n_ctx=4096] [n_predict=256]\n", argv[0]);
        return 2;
    }
    const int threads = argc > 5 ? std::atoi(argv[5]) : 8;
    const int n_ctx = argc > 6 ? std::atoi(argv[6]) : 4096;
    const int n_predict = argc > 7 ? std::atoi(argv[7]) : 256;
    void *handle = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
    if (!handle) {
        std::fprintf(stderr, "dlopen failed: %s\n", dlerror());
        return 2;
    }
    Api api{};
    api.load(handle, "llama_backend_init", api.backend_init);
    api.load(handle, "llama_backend_free", api.backend_free);
    api.load(handle, "llama_model_default_params", api.model_default_params);
    api.load(handle, "llama_model_load_from_file", api.model_load);
    api.load(handle, "llama_model_free", api.model_free);
    api.load(handle, "llama_model_get_vocab", api.model_vocab);
    api.load(handle, "llama_model_chat_template", api.model_template);
    api.load(handle, "llama_model_desc", api.model_desc);
    api.load(handle, "llama_context_default_params", api.context_default_params);
    api.load(handle, "llama_init_from_model", api.context_init);
    api.load(handle, "llama_free", api.context_free);
    api.load(handle, "llama_get_memory", api.memory);
    api.load(handle, "llama_memory_clear", api.memory_clear);
    api.load(handle, "llama_tokenize", api.tokenize);
    api.load(handle, "llama_vocab_get_add_bos", api.add_bos);
    api.load(handle, "llama_vocab_n_tokens", api.vocab_size);
    api.load(handle, "llama_vocab_is_eog", api.is_eog);
    api.load(handle, "llama_token_to_piece", api.piece);
    api.load(handle, "llama_batch_get_one", api.batch_one);
    api.load(handle, "llama_decode", api.decode);
    api.load(handle, "llama_get_logits_ith", api.logits);
    api.load(handle, "llama_chat_apply_template", api.chat_template);
    api.load(handle, "llama_log_set", api.log_set);
    api.log_set(quiet_log, nullptr);
    api.backend_init();

    std::vector<std::string> prompts;
    std::ifstream input(argv[3], std::ios::binary);
    if (!input) {
        std::fprintf(stderr, "cannot read prompts\n");
        return 2;
    }
    std::string record;
    while (std::getline(input, record, '\0')) if (!record.empty()) prompts.push_back(record);

    const auto load_start = Clock::now();
    auto model_params = api.model_default_params();
    model_params.n_gpu_layers = 0;
    model_params.use_extra_bufts = false;
    llama_model *model = api.model_load(argv[2], model_params);
    if (!model) {
        std::fprintf(stderr, "model load failed\n");
        return 3;
    }
    const llama_vocab *vocab = api.model_vocab(model);
    char desc[256] = {0};
    api.model_desc(model, desc, sizeof(desc));
    auto context_params = api.context_default_params();
    context_params.n_ctx = n_ctx;
    context_params.n_batch = 512;
    context_params.n_ubatch = 512;
    context_params.n_seq_max = 1;
    context_params.n_threads = threads;
    context_params.n_threads_batch = threads;
    context_params.embeddings = false;
    llama_context *ctx = api.context_init(model, context_params);
    if (!ctx) {
        std::fprintf(stderr, "context creation failed\n");
        return 3;
    }
    const auto load_end = Clock::now();
    FILE *out = std::fopen(argv[4], "wb");
    if (!out) return 2;
    std::fprintf(out, "{\"model\":\"%s\",\"model_desc\":\"%s\",\"n_ctx\":%d,\"threads\":%d,\"load_ms\":%.3f,\"rss_after_load_kb\":%lld,\"results\":[",
        escape(argv[2]).c_str(), escape(desc).c_str(), n_ctx, threads,
        milliseconds(load_start, load_end), kb_field("/proc/self/status", "VmRSS"));

    for (size_t prompt_index = 0; prompt_index < prompts.size(); ++prompt_index) {
        api.memory_clear(api.memory(ctx), true);
        llama_chat_message message{"user", prompts[prompt_index].c_str()};
        const char *tmpl = api.model_template(model, nullptr);
        if (!tmpl) {
            std::fprintf(stderr, "model has no chat template\n");
            return 4;
        }
        int32_t formatted_size = api.chat_template(tmpl, &message, 1, true, nullptr, 0);
        if (formatted_size < 0) {
            std::fprintf(stderr, "chat template sizing failed\n");
            return 4;
        }
        std::vector<char> formatted_buf(static_cast<size_t>(formatted_size) + 1);
        formatted_size = api.chat_template(tmpl, &message, 1, true, formatted_buf.data(), formatted_buf.size());
        std::string formatted(formatted_buf.data(), static_cast<size_t>(formatted_size));
        // llama_chat_apply_template's legacy wrapper does not expose the
        // enable_thinking kwarg. llama.rn passes it through minja; this is the
        // equivalent Qwen prefill for enable_thinking=false.
        const char *empty_think = std::getenv("EMPTY_THINK_PREFILL");
        if (empty_think && std::strcmp(empty_think, "0") != 0) {
            formatted += "<think>\n\n</think>\n\n";
        }
        std::vector<llama_token> tokens(formatted.size() * 2 + 256);
        int32_t count = api.tokenize(vocab, formatted.data(), formatted.size(), tokens.data(), tokens.size(), api.add_bos(vocab), true);
        if (count < 0) {
            tokens.resize(static_cast<size_t>(-count) + 16);
            count = api.tokenize(vocab, formatted.data(), formatted.size(), tokens.data(), tokens.size(), api.add_bos(vocab), true);
        }
        if (count <= 0 || count + n_predict >= n_ctx) {
            std::fprintf(stderr, "invalid token count %d\n", count);
            return 4;
        }
        tokens.resize(count);
        const auto eval_start = Clock::now();
        for (int32_t offset = 0; offset < count; offset += 512) {
            const int32_t size = std::min<int32_t>(512, count - offset);
            llama_batch batch = api.batch_one(tokens.data() + offset, size);
            const int rc = api.decode(ctx, batch);
            if (rc != 0) {
                std::fprintf(stderr, "prompt decode failed: %d\n", rc);
                return 4;
            }
        }
        const auto eval_end = Clock::now();
        const auto generation_start = Clock::now();
        std::string answer;
        int generated = 0;
        bool stopped_eog = false;
        for (; generated < n_predict; ++generated) {
            float *logits = api.logits(ctx, -1);
            const int32_t vocab_size = api.vocab_size(vocab);
            llama_token token = 0;
            float best = logits[0];
            for (int32_t i = 1; i < vocab_size; ++i) {
                if (logits[i] > best) {
                    best = logits[i];
                    token = i;
                }
            }
            if (api.is_eog(vocab, token)) {
                stopped_eog = true;
                break;
            }
            char piece_buf[256];
            int32_t piece_size = api.piece(vocab, token, piece_buf, sizeof(piece_buf), 0, true);
            if (piece_size > 0) answer.append(piece_buf, static_cast<size_t>(piece_size));
            llama_batch batch = api.batch_one(&token, 1);
            const int rc = api.decode(ctx, batch);
            if (rc != 0) {
                std::fprintf(stderr, "generation decode failed: %d\n", rc);
                return 4;
            }
        }
        const auto generation_end = Clock::now();
        const double generation_ms = milliseconds(generation_start, generation_end);
        std::fprintf(out, "%s{\"index\":%zu,\"prompt_tokens\":%d,\"generated_tokens\":%d,\"prompt_ms\":%.3f,\"generation_ms\":%.3f,\"tokens_per_second\":%.3f,\"stopped_eog\":%s,\"answer\":\"%s\",\"formatted_prompt\":\"%s\"}",
            prompt_index ? "," : "", prompt_index, count, generated,
            milliseconds(eval_start, eval_end), generation_ms,
            generated > 0 ? generated * 1000.0 / generation_ms : 0.0,
            stopped_eog ? "true" : "false", escape(answer).c_str(), escape(formatted).c_str());
        std::fflush(out);
    }
    std::fprintf(out, "],\"rss_end_kb\":%lld,\"pss_kb\":%lld}\n",
        kb_field("/proc/self/status", "VmRSS"), kb_field("/proc/self/smaps_rollup", "Pss"));
    std::fclose(out);
    api.context_free(ctx);
    api.model_free(model);
    api.backend_free();
    dlclose(handle);
    return 0;
}
