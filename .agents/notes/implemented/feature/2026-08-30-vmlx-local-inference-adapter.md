# Agent Note: vMLX local-inference LLM adapter plugin

Status: implemented

English | [中文](2026-08-30-vmlx-local-inference-adapter.zh.md)

## Problem

DeepSeek Harness shipped two LLM adapters: the direct DeepSeek adapter (`dsh-llm-deepseek`) and the pi-ai multi-provider adapter (`dsh-llm-pi-ai`). Both target hosted API endpoints. Users running [vMLX](https://github.com/jjang-ai/vmlx) — a high-performance local MLX inference server for Apple Silicon — had to route through `dsh-llm-pi-ai` as a hand-declared `openai-completions` gateway route, which required knowing pi-ai internals and adding `@earendil-works/pi-ai` as a dependency.

vMLX exposes its own OpenAI-compatible SSE streaming endpoint at `http://localhost:8000/v1/chat/completions` with the optional `enable_thinking` extension that surfaces model reasoning content separately, and its L1/L2 KV cache reports prefix hits through `prompt_tokens_details.cached_tokens`. A dedicated plugin removes the indirection and exposes vMLX-specific defaults, thinking-mode support, and JANG model catalog conventions without pi-ai.

## Decision

`packages/llm/llm-vmlx` is a new `dsh-llm` adapter plugin that registers a single `vmlx` provider route. It follows the same direct-fetch pattern as `dsh-llm-deepseek` (fetch + SSE via `eventsource-parser`, `translate.ts`, `serialize.ts`, `adapter.ts`, `types.ts`), with these vMLX-specific choices:

- **No API key required by default.** Local vMLX servers accept unauthenticated requests. The `apiKeyEnv` field is optional; when absent, `$VMLX_API_KEY` is checked as a convenience. A proxy deployment sets `apiKeyEnv` explicitly.
- **`enable_thinking`** replaces DeepSeek's `reasoning_effort` wire field. vMLX's built-in `<think>` block extractor activates when `enable_thinking: true` is sent; extracted content arrives as `reasoning_content` deltas and maps to `ReasoningBlock` entries.
- **Text-only input.** Image content throws `UNSUPPORTED_CONTENT` rather than silently dropping it. vMLX vision support would require extending `serialize.ts` to inline base64 images.
- **Single route.** One plugin instance owns one `vmlx` route; multiple simultaneous vMLX instances require multiple plugin entries with patched `baseURL`.
- **`$VMLX_BASE_URL` override.** The base URL resolves per operation from the environment variable first, then from config. This follows `dsh-llm-deepseek`'s `$DEEPSEEK_BASE_URL` pattern.
- **Cache accounting.** `prompt_tokens_details.cached_tokens` is subtracted from `inputTokens` to maintain the harness disjoint-count convention.

The plugin does not import `@earendil-works/pi-ai`; its only dependency beyond the harness packages and `eventsource-parser` is `@deepseek-ai/schemastery`.

## Alternatives considered

**Route through `dsh-llm-pi-ai` as a hand-declared gateway** — rejected. It requires the caller to know `api: openai-completions`, the pi-ai package dependency, and offers no vMLX-specific config surface (thinking mode, `$VMLX_BASE_URL`, JANG model docs).

**Extend `dsh-llm-deepseek` with a `baseURL` override** — rejected. DeepSeek's wire format has DeepSeek-specific fields (`thinking.type`, `dsh_session_log`, Files API), and sharing the adapter would add untested surface area on a non-DeepSeek endpoint. A dedicated thin adapter is cheaper and clearer.

**Use the pi-ai adapter and wrap it in a convenience config fragment** — rejected. Cordis config fragments are not the right abstraction for a new provider; a plugin is.

## Verification

- `packages/llm/llm-vmlx/tests/loader-composition.spec.ts` — boots from a test-only `cordis.yml` through the actual Loader and verifies the `vmlx` route registers and is listed in `ctx.llm.listProviders()`.
- Type check: `tsc --project packages/llm/llm-vmlx/tsconfig.json --noEmit` passes with no logic errors (only TS6305 build-order cascade errors that vanish once the dependency chain is built with `pnpm run build`).
