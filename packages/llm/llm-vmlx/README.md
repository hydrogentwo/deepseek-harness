---
description: "The vMLX local-inference adapter for users and maintainers routing the harness LLM service to a locally running vMLX server."
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-vmlx

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-llm-vmlx` connects DeepSeek Harness to a locally running [vMLX](https://github.com/jjang-ai/vmlx) inference server. vMLX is a high-performance MLX-based inference engine for Apple Silicon that exposes an OpenAI-compatible streaming API with continuous batching, multi-layer KV caching, JANG adaptive quantization, and support for every major model family (DeepSeek, Qwen, Llama, Gemma, and hundreds more from mlx-community or JANGQ-AI on HuggingFace).

The plugin registers a single `vmlx` provider route. Connection facts — base URL, optional API key, thinking-mode toggle — resolve per request, so editing the user settings document changes the next request without a restart.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

---

<a id="use-this-package"></a>
## Use this package

### Prerequisites

Start a vMLX server before using this plugin:

```sh
# Install vMLX
pip install vmlx      # or: uv tool install vmlx / pipx install vmlx

# Start a model (default port 8000)
vmlx serve mlx-community/Qwen3-8B-4bit

# Or a JANG ultra-compressed model
vmlx serve JANGQ-AI/DeepSeek-V3-0324-JANG_4M
```

vMLX is macOS only (Apple Silicon). The harness plugin itself runs on any Node.js platform; the server must be reachable at the configured `baseURL`.

### Minimal configuration

```yaml
- name: '@deepseek-ai/dsh-llm-vmlx'
  config:
    baseURL: http://localhost:8000   # vMLX default port
```

A request selects the route with `provider: vmlx`; the model id passes through to vMLX unchanged. No API key is needed for a local server.

### Full configuration reference

```yaml
- name: '@deepseek-ai/dsh-llm-vmlx'
  config:
    baseURL: http://localhost:8000      # vMLX base URL; $VMLX_BASE_URL wins when set
    apiKeyEnv: VMLX_API_KEY            # optional; needed only behind a reverse proxy
    enableThinking: false              # set true for reasoning models (QwQ, R1, etc.)
    maxTokens: 32768                   # default per-request output cap
    defaultContextWindow: 131072       # fallback context capacity for uncatalogued models
    streamIdleTimeoutMs: 300000        # maximum idle interval per stream read
    retryPolicy:
      mode: normal
      maxRetries: 5
    models:
      - id: mlx-community/Qwen3-8B-4bit
        name: Qwen3 8B (4-bit)
        contextWindow: 32768
      - id: JANGQ-AI/DeepSeek-V3-0324-JANG_4M
        name: DeepSeek V3 JANG 4M
        contextWindow: 131072
      - id: mlx-community/QwQ-32B-4bit
        name: QwQ-32B (4-bit)
        contextWindow: 32768
```

| Field | Default | Meaning |
|---|---|---|
| `baseURL` | `http://localhost:8000` | vMLX server base URL; `$VMLX_BASE_URL` wins when set |
| `apiKeyEnv` | absent | Environment-variable name for an optional bearer token |
| `enableThinking` | `false` | Send `enable_thinking: true` on every request (for reasoning models) |
| `maxTokens` | `32,768` | Default per-request output cap; explicit request values win |
| `defaultContextWindow` | `131,072` | Context capacity fallback for uncatalogued models |
| `streamIdleTimeoutMs` | `300,000` | Maximum idle interval while one stream read is outstanding |
| `retryPolicy` | normal, 5 retries | Provider-owned retry policy |
| `models` | `[]` | Advisory catalog shown by discovery surfaces; requests pass any model id through |

### Dynamic configuration

A `llm-vmlx:` section in the user settings document overrides any field without a restart. The base URL resolves per operation from `$VMLX_BASE_URL` then the config, so pointing vMLX at a different port only requires editing the environment variable or the settings document.

### Thinking mode

vMLX's built-in `<think>` block parser extracts reasoning content before streaming it. Set `enableThinking: true` when serving reasoning models (QwQ, DeepSeek-R1 variants, Qwen3-thinking, etc.); leave it off for standard chat models. The harness renders extracted reasoning as a `ReasoningBlock` in the session log.

### JANG models

JANG adaptive mixed-precision models from [JANGQ-AI on HuggingFace](https://huggingface.co/JANGQ-AI) achieve better accuracy-per-GB than standard MLX quantization. Pass their repo id directly as the model id:

```yaml
models:
  - id: JANGQ-AI/DeepSeek-V3-0324-JANG_4M
    name: DeepSeek V3 JANG 4M
    contextWindow: 131072
  - id: JANGQ-AI/Qwen3.5-Coder-Rerank-397B-A27B-JANG_2L
    name: Qwen3.5 Coder 397B JANG 2L
    contextWindow: 131072
```

### Multi-Mac distributed inference

For models that require more RAM than a single Mac provides, vMLX supports pipeline parallelism across multiple Macs. The plugin connects to the coordinator Mac's endpoint as usual; the distributed cluster is transparent from the plugin's perspective.

```sh
# Worker Macs:
vmlx-worker --secret mysecret

# Coordinator Mac (runs the harness):
vmlx serve JANGQ-AI/Qwen3.5-Coder-Rerank-397B-A27B-JANG_2L \
  --distributed --cluster-secret mysecret
```

---

<a id="understand-the-implementation"></a>
## Understand the implementation

The plugin owns three source files plus the entry point:

| File | Responsibility |
|---|---|
| `src/types.ts` | vMLX wire types (request, response chunk, usage) |
| `src/sse.ts` | SSE byte-stream decoder, based on `eventsource-parser` |
| `src/translate.ts` | Wire-chunk → harness `StreamChunk` translation |
| `src/serialize.ts` | Harness messages → vMLX wire request serialization |
| `src/adapter.ts` | `VmlxAdapter extends LlmAdapter`, fetch + stream lifecycle |
| `src/index.ts` | Cordis plugin wiring (`apply`, `Config`, `name`, `inject`) |

`VmlxAdapter.stream()` resolves connection facts once per call, fetches the vMLX endpoint, and passes the SSE body through `parseSse` → `translate` → harness `StreamChunk` sequence. An idle watchdog fires `TIMEOUT` when the server stops sending for `streamIdleTimeoutMs`. Non-2xx responses map to stable `LlmError` codes (`AUTH`, `RATE_LIMIT`, `INVALID_REQUEST`, `HTTP_<status>`).

---

<a id="further-exploration"></a>
## Further Exploration

- [vMLX repository](https://github.com/jjang-ai/vmlx) — server, features, model list, JANG quantization
- [JANGQ-AI on HuggingFace](https://huggingface.co/JANGQ-AI) — pre-quantized JANG models
- [mlx-community on HuggingFace](https://huggingface.co/mlx-community) — standard MLX quantized models
- [dsh-llm-deepseek](../llm-deepseek/README.md) — reference implementation for the direct-fetch adapter pattern
- [Adding an LLM adapter](../../../docs/cookbook/adding-an-llm-adapter.md) — adapter protocol obligations

---

<a id="model-experience"></a>
## Model Experience

### Request context and condition

#### What the model sees

Text messages, system prompts, tool schemas, and tool results are serialized in the standard OpenAI chat-completions format and sent to vMLX. Image content is not supported by this adapter; requests containing images throw `UNSUPPORTED_CONTENT`.

When `enableThinking: true` is configured, the request carries `enable_thinking: true`, which instructs vMLX to activate its built-in `<think>` block extractor. Extracted reasoning content arrives as `reasoning_content` deltas and is stored as `ReasoningBlock` entries in the session log, distinct from the visible `TextBlock` response.

#### Token effect

Direct: every token in the assembled prompt and response is counted. Usage arrives in the vMLX `usage` object at end-of-stream; prompt cache hits, when reported by vMLX, are subtracted from `inputTokens` to keep the harness disjoint-count convention.

#### KV Cache effect

vMLX's L1 (memory) and L2 (disk) caches operate inside the vMLX server and are transparent to the harness. The cache state is preserved across requests for the same model session. The harness prompt assembly may prefix-stabilize system prompts and tool schemas across turns, which benefits from vMLX's prefix cache; vMLX reports cached token counts through `prompt_tokens_details.cached_tokens` when a prefix hit occurs.

---

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- **Text-only input** — image content throws `UNSUPPORTED_CONTENT`. Extend `src/serialize.ts` to inline base64 images when vMLX vision support is needed.
- **Single route** — the plugin registers exactly one `vmlx` route. Serving multiple simultaneously running vMLX instances (different ports or models) requires multiple plugin entries with patched `id` and `config.baseURL`.
- **macOS only** — vMLX requires Apple Silicon; the plugin itself is platform-neutral and connects over HTTP, but the server must be running.
- **No model id validation** — uncatalogued model ids pass through to vMLX unchanged; a wrong id fails at the HTTP level with `INVALID_REQUEST` rather than at plugin load.
