import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerProvider("omlx-inkling", {
    name: "Local oMLX (Inkling)",
    baseUrl: "http://127.0.0.1:60000/v1",
    apiKey: "$OMLX_API_KEY",
    api: "openai-completions",
    compat: { maxTokensField: "max_tokens", supportsDeveloperRole: false },
    models: [
      {
        type: "chat",
        id: "Inkling-2-Mini",
        name: "Inkling 2 Mini (local oMLX)",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 131072,
        maxTokens: 8192,
      },
    ],
  });
}
