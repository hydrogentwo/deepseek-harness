# Agent Note: vMLX 本地推理 LLM 适配器插件

Status: implemented

[English](2026-08-30-vmlx-local-inference-adapter.md) | 中文

## 问题

DeepSeek Harness 已有两个 LLM 适配器：直连 DeepSeek 适配器（`dsh-llm-deepseek`）和 pi-ai 多提供者适配器（`dsh-llm-pi-ai`），均面向托管 API 端点。运行 [vMLX](https://github.com/jjang-ai/vmlx)（一款面向 Apple Silicon 的高性能本地 MLX 推理服务器）的用户须通过 `dsh-llm-pi-ai` 的手动声明 `openai-completions` 网关路由接入，这要求了解 pi-ai 内部实现并添加 `@earendil-works/pi-ai` 依赖。

vMLX 在 `http://localhost:8000/v1/chat/completions` 暴露 OpenAI 兼容的 SSE 流式端点，并提供 `enable_thinking` 扩展（用于单独输出模型推理内容），以及通过 `prompt_tokens_details.cached_tokens` 报告 L1/L2 KV 缓存前缀命中。专用插件消除了这层间接依赖，无需 pi-ai 即可提供 vMLX 特定的默认值、思维模式支持和 JANG 模型目录约定。

## 决策

`packages/llm/llm-vmlx` 是新的 `dsh-llm` 适配器插件，注册单个 `vmlx` 提供者路由。遵循与 `dsh-llm-deepseek` 相同的直连抓取模式（fetch + SSE，通过 `eventsource-parser`、`translate.ts`、`serialize.ts`、`adapter.ts`、`types.ts`），并包含以下 vMLX 特定选择：

- **默认不需要 API Key。** 本地 vMLX 服务器接受未认证请求。`apiKeyEnv` 字段可选；未设置时检查 `$VMLX_API_KEY` 作为便捷方式。代理部署可显式设置 `apiKeyEnv`。
- **`enable_thinking`** 替代 DeepSeek 的 `reasoning_effort` 电路字段。发送 `enable_thinking: true` 时，vMLX 内置的 `<think>` 块提取器激活；提取内容以 `reasoning_content` delta 形式到达，并映射为 `ReasoningBlock` 条目。
- **仅支持文本输入。** 图像内容抛出 `UNSUPPORTED_CONTENT` 而非静默丢弃。支持 vMLX 视觉功能需扩展 `serialize.ts` 内联 base64 图像。
- **单一路由。** 一个插件实例拥有一个 `vmlx` 路由；同时运行多个 vMLX 实例需配置多个插件条目并分别设置 `baseURL`。
- **`$VMLX_BASE_URL` 覆盖。** 基础 URL 每次操作时优先从环境变量解析，再回退到配置。遵循 `dsh-llm-deepseek` 的 `$DEEPSEEK_BASE_URL` 模式。
- **缓存计数。** `prompt_tokens_details.cached_tokens` 从 `inputTokens` 中扣除，以维持 harness 的不重叠计数约定。

插件不导入 `@earendil-works/pi-ai`；除 harness 包和 `eventsource-parser` 外，唯一依赖为 `@deepseek-ai/schemastery`。

## 已考虑的替代方案

**通过 `dsh-llm-pi-ai` 作为手动声明网关路由** — 已拒绝。需要调用方了解 `api: openai-completions`、pi-ai 包依赖，且无法提供 vMLX 特定的配置界面（思维模式、`$VMLX_BASE_URL`、JANG 模型文档）。

**扩展 `dsh-llm-deepseek` 支持 `baseURL` 覆盖** — 已拒绝。DeepSeek 的电路格式包含 DeepSeek 特定字段（`thinking.type`、`dsh_session_log`、Files API），共享适配器会在非 DeepSeek 端点上增加未经测试的接口面积。专用精简适配器更简洁。

**使用 pi-ai 适配器并封装便捷配置片段** — 已拒绝。Cordis 配置片段不是新提供者的合适抽象；插件才是。

## 验证

- `packages/llm/llm-vmlx/tests/loader-composition.spec.ts` — 通过实际 Loader 从测试专用 `cordis.yml` 启动，验证 `vmlx` 路由注册并出现在 `ctx.llm.listProviders()` 中。
- 类型检查：`tsc --project packages/llm/llm-vmlx/tsconfig.json --noEmit` 无逻辑错误通过（仅有 TS6305 构建顺序级联错误，使用 `pnpm run build` 构建依赖链后消失）。
