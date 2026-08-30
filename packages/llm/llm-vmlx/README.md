---
description: "The vMLX chat-completions adapter for users and maintainers configuring the vmlx provider route against a self-hosted Apple-Silicon vMLX server."
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-vmlx

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-llm-vmlx` connects the harness LLM service to a local [vMLX](https://github.com/jjang-ai/vmlx) inference server: it owns the `vmlx` provider route and translates vMLX's OpenAI-compatible chat-completions SSE into the harness stream-chunk protocol. With it a composition can stream the model currently loaded by a self-hosted vMLX server on Apple Silicon, with configurable thinking and reasoning effort and an advisory model catalog. Connection facts — endpoint, catalog, key, thinking policy — resolve per request, so editing the user settings document changes the next request without a restart. vMLX serves without an API key by default, so the route works unauthenticated on a trusted local host, or with a key when the server was started with `--api-key`.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin when a composition streams models through a self-hosted vMLX server on the same machine or a trusted local network. It registers the single `vmlx` route and resolves connection facts per request, so a composition entry plus an optional user settings section drive the whole adapter.

### When to choose it

Choose this adapter when the deployment targets a local vMLX server (`vmlx-engine serve <model>`, OpenAI-compatible surface on port 8000 by default). Choose `dsh-llm-pi-ai` when the same composition also routes other providers or hand-declared gateways through pi-ai catalogs, and `dsh-llm-deepseek` for DeepSeek's official API; route names do not collide, so all three can be mounted side by side. Registering any other adapter for `vmlx` fails with `DUPLICATE_ADAPTER`.

### Minimal configuration

```yaml
- name: '@deepseek-ai/dsh-llm-vmlx'
  config:
    apiKeyEnv: VMLX_API_KEY      # optional; omit to reach an unsecured local server
    baseURL: http://127.0.0.1:8000/v1 # optional; $VMLX_BASE_URL then this default
    reasoningEffort: high        # optional; off | low | high | max
    maxTokens: 4096              # optional per-request output cap
```

A request selects the route with `provider: vmlx`; the model id passes through to the wire, so the model a vMLX server currently serves needs no re-registration. Omitted `models` advertises the single `local` id that vMLX serves out of the box, with an 8,192-token context window fallback; an explicit list replaces those defaults, and unlisted model ids still pass through as text-only routes. Clients, including model discovery tools, can read the advisory entries through `ctx.llm.listModels('vmlx')`, and the settings surface can fetch the server's authoritative served ids through the discovery action, which interrogates `GET {baseURL}/models` with the route's stored credential when one is configured.

| Field | Default | Meaning |
|---|---|---|
| `apiKeyEnv` | unset | Credential reference resolved per request through the credentials seam, then the environment; unset sends no `Authorization` header |
| `baseURL` | `http://127.0.0.1:8000/v1` | Endpoint base; `$VMLX_BASE_URL` wins when set |
| `thinking` | unset | Deployment policy; `disabled` locks every request to `off` |
| `reasoningEffort` | unset | Default effort: `off`, `low`, `high`, or `max`; unset follows the model template's default |
| `maxTokens` | `4,096` | Per-request output cap; a model's own cap and explicit request values win |
| `defaultContextWindow` | `8,192` | Capacity fallback for models without an exact value |
| `models` | `local` | Advisory catalog shown by discovery consumers |
| `streamIdleTimeoutMs` | `300,000` | Maximum provider idle time per outstanding stream read |
| `retryPolicy` | normal, 5 retries | Provider-owned retry policy executed by `dsh-llm-retry` |

The generated [configuration catalog](../../../docs/config-catalog.md) is the exhaustive source for every accepted field and its JSDoc.

### Thinking and reasoning effort

`reasoningEffort` selects the advertised default. Exact-model metadata exposes ordered `off`, `low`, `high`, and `max` efforts when deployment policy permits thinking. `low`, `high`, and `max` enable thinking and serialize as `reasoning_effort`, while `off` sends `enable_thinking: false` and omits the field. An unsupported value fails with `UNSUPPORTED_REASONING_EFFORT` before network I/O, and `thinking: disabled` rejects any non-`off` effort at plugin load. Requests with `purpose: 'session-title'` force thinking off to reserve output for visible title text. No effort anywhere leaves the model template's own default in charge.

### Dynamic configuration

Connection facts are re-read once per operation through the optional settings and credentials seams. A `llm-vmlx:` section in the user settings document overrides any field without a restart; a snapshot that fails a beyond-schema bound keeps the last good facts and logs the failure. The API key resolves per stream call from the same snapshot that supplies the endpoint and idle budget, so a rejected settings generation contributes none of them. The retry policy is the one fact captured at registration: when its resolved value changes, the plugin re-registers the route in place, in one synchronous section, so no request observes a gap.

### Failures and recovery

Non-2xx responses fail with stable codes: `AUTH` (401/403), `RATE_LIMIT` (429), `CONTEXT_WINDOW_EXCEEDED` (context-window wording on 400), `INVALID_REQUEST` (413), `SERVER` (5xx), and `HTTP_<status>` otherwise; a `retry-after` header and `x-request-id`/`x-vmlx-request-id` are surfaced when present. Pre-response transport failures throw `TRANSPORT`, caller aborts throw `ABORTED`, and stream-idle expiry throws `TIMEOUT`. Protocol violations throw `STREAM_CLOSED` or `MALFORMED_RESPONSE`, and a terminal `stop` with no content blocks becomes `EMPTY_RESPONSE`, which the default retry policy retries. A request with no key anywhere fails with `MISSING_CREDENTIAL`, and a malformed credential fails with `INVALID_CREDENTIAL` naming the reference to fix — never any part of the key.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design behind the adapter; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The plugin is built on one explicit resolve step and one registration fact. `resolveAdapterOptions()` is the single path from raw config to validated connection facts, and the adapter re-reads those facts through a thunk once per operation — base URL, catalog, request defaults, and idle budget all take effect on the next request, while an in-flight stream keeps the facts it started with. The only fact captured at registration is the retry policy: when its resolved value changes, the plugin re-registers the route in place, in one synchronous registry section, so no request observes a gap. The optional API key resolves per call through the credentials seam with the environment as the fallback plane, and an unset reference means no `Authorization` header at all — the normal state for a trusted local server.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `Config` schema, per-request resolution, settings and credential wiring, model discovery |
| [`src/adapter.ts`](src/adapter.ts) | The `VmlxAdapter`: model resolution, fetch streaming with idle timeout, failure classification |
| [`src/serialize.ts`](src/serialize.ts) | Wire serialization: thinking defaults, tool messages, text-only image projection |
| [`src/sse.ts`](src/sse.ts) | `eventsource-parser` SSE framing for the direct `fetch` stream |
| [`src/translate.ts`](src/translate.ts) | SSE payload translation into harness `StreamChunk` values |
| [`src/discovery.ts`](src/discovery.ts) | `GET {baseURL}/models` listing for the settings surface |
| [`src/types.ts`](src/types.ts) | Wire-level types shared by the modules above |

### Wire flow

One `stream()` call makes one chat request: resolve deterministic request facts, fetch `{baseURL}/chat/completions` with shared attribution outside model input, and translate the SSE stream into the harness protocol. Every chat call carries the stable anonymous user id; when a credential is configured it also carries `Authorization: Bearer <key>`. Reasoning history is serialized back verbatim on reasoned turns, tool results cross as standalone `role: 'tool'` messages, and cache-read accounting maps vMLX's `prompt_tokens_details.cached_tokens` into harness usage.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the service contract to sibling adapters, the retry executor, and the shared types.

- [dsh-llm service](../llm/README.md) — the provider-neutral service this adapter registers on.
- [llm-deepseek adapter](../llm-deepseek/README.md) — the official DeepSeek adapter with thinking, images, and request extensions.
- [llm-pi-ai adapter](../llm-pi-ai/README.md) — the library-backed adapter serving other providers and hand-declared gateways.
- [LLM streaming subsystem](../../../docs/subsystems/llm-streaming.md) — the `StreamChunk` protocol and adapter contract.
- [llm-retry](../llm-retry/README.md) — the retry executor that applies this adapter's `retryPolicy`.
- [Mandatory app attribution headers](../../../.agents/notes/implemented/architecture/2026-06-21-mandatory-app-attribution-headers.md) — the identity every provider request carries.

-----

<a id="model-experience"></a>
## Model Experience

### vMLX request

#### What the model sees

The selected vMLX model receives the harness system prompt, message history, tool schemas, stop sequences, and call config (`maxTokens`, `reasoningEffort`, `temperature`) without adapter-authored prompt prose. Durable image history is projected into deterministic text placeholders such as `` `[image omitted because this model accepts text only; ...]` `` because this first adapter version serves text models only; the session log keeps the original references. Reasoning content from a prior assistant turn is passed back verbatim as `reasoning_content`, whether or not that turn called a tool, and the `enable_thinking`/`reasoning_effort` fields carry the resolved thinking policy.

#### Token effect

Provider tokenization governs exact text input. The adapter projects images into stable placeholder text and sends tool results as standalone `role: 'tool'` messages, so the model pays only for the placeholder text, never image tokens. Reasoning passback carries every reasoned turn's chain of thought into later requests. Cache-read usage is reported when the server supplies `prompt_tokens_details.cached_tokens`. `totalTokens` is the exact `prompt_tokens + completion_tokens` aggregate and is omitted if a supplied `total_tokens` disagrees.

#### KV Cache effect

An unchanged assembled prefix is eligible for vMLX cache reuse, which this adapter reports in usage. Deterministic image placeholders keep history byte-stable across identical requests, but a changed prompt, schema, history, model route, or reasoning passback may prevent reuse from the first affected token; reasoning passback appends on every reasoned turn. Server-side cache availability and eviction remain outside the package contract.

### vMLX response

#### What the model sees

Reasoning, text, and raw-string tool arguments are translated into harness chunks for the loop to log and assemble.

#### Token effect

Generated tokens follow the request's logged reasoning effort and `maxTokens`; only loop-retained blocks affect later input.

#### KV Cache effect

Loop-retained response blocks append to the next request and preserve its earlier reusable prefix; dropped blocks have no later cache effect. Changing the provider or model selects a different cache domain.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define where the adapter stops and future work begins. They are current package constraints, not a general vMLX comparison or a task backlog.

- **Text-only requests** — image blocks are projected into deterministic text placeholders rather than sent as `image_url` parts; vision models and image generation are deferred to a future adapter version.
- **No request extensions** — unlike `dsh-llm-deepseek`, the adapter defines no `dsh.llm.requestExtensions`-style seam; vMLX-specific top-level fields beyond `enable_thinking`/`reasoning_effort` are not prepared.
- **`tool_choice` is not mapped** — not part of the core vocabulary (shared with the pi-ai twin).
- **Requests use raw `fetch`, not `@cordisjs/plugin-http`** — no shared proxy or interception configuration.
- **The catalog is advisory** — vMLX commonly omits capacities from its `/models` listing, so `contextWindow`/`maxTokens` fall back to the static catalog defaults (`8,192`/`4,096`) for unknown ids.
- **Unauthenticated by default** — omitting `apiKeyEnv` sends no `Authorization` header; deployments that need a key must configure the reference and start vMLX with `--api-key`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is non-authoritative working context: undecided directions and notes for maintainers. Shipped behavior and accepted rationale live in the sections above, the package code, and the linked Agent Notes.

- The `off` reasoning effort never crosses the wire as `reasoning_effort: 'off'`; it serializes as `enable_thinking: false` and omits the field, which keeps the wire spelling valid for servers that reject unknown effort values.
- `enable_thinking`/`reasoning_effort` follow the DeepSeek-style request extensions vMLX accepts; if upstream vMLX moves to a different thinking contract, the mapping in `src/serialize.ts` is the only place to change.

</details>
