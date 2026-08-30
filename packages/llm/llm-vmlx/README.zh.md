---
description: "面向用户和维护者的 vMLX 本地推理适配器，将 harness LLM 服务路由到本地运行的 vMLX 服务器。"
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-vmlx

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-llm-vmlx` 将 DeepSeek Harness 连接到本地运行的 [vMLX](https://github.com/jjang-ai/vmlx) 推理服务器。vMLX 是一款面向 Apple Silicon 的高性能 MLX 推理引擎，提供 OpenAI 兼容的流式 API，支持持续批处理、多层 KV 缓存、JANG 自适应量化以及主流模型系列（DeepSeek、Qwen、Llama、Gemma 等）。

该插件注册单个 `vmlx` 提供者路由。连接信息（基础 URL、可选 API Key、思维模式开关）在每次请求时解析，因此编辑用户设置文档无需重启即可生效。

## 目录

- [使用此包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [延伸探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)

---

<a id="use-this-package"></a>
## 使用此包

### 前置条件

使用本插件前，请先启动 vMLX 服务器：

```sh
# Install vMLX
pip install vmlx      # or: uv tool install vmlx / pipx install vmlx

# Start a model (default port 8000)
vmlx serve mlx-community/Qwen3-8B-4bit

# Or a JANG ultra-compressed model
vmlx serve JANGQ-AI/DeepSeek-V3-0324-JANG_4M
```

vMLX 仅支持 macOS（Apple Silicon）。harness 插件本身可在任何 Node.js 平台运行；服务器须在配置的 `baseURL` 可访问。

### 最简配置

```yaml
- name: '@deepseek-ai/dsh-llm-vmlx'
  config:
    baseURL: http://localhost:8000   # vMLX default port
```

请求通过 `provider: vmlx` 选择路由；模型 id 直接透传给 vMLX。本地服务器无需 API Key。

### 完整配置参考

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

| 字段 | 默认值 | 含义 |
|---|---|---|
| `baseURL` | `http://localhost:8000` | vMLX 服务器基础 URL；设置 `$VMLX_BASE_URL` 时优先使用 |
| `apiKeyEnv` | 无 | 可选 bearer token 的环境变量名 |
| `enableThinking` | `false` | 每次请求发送 `enable_thinking: true`（用于推理模型） |
| `maxTokens` | `32,768` | 默认单次请求输出上限；显式请求值优先 |
| `defaultContextWindow` | `131,072` | 未编目模型的上下文容量回退值 |
| `streamIdleTimeoutMs` | `300,000` | 流读取的最大空闲时间（毫秒） |
| `retryPolicy` | 普通模式，5 次重试 | 提供者重试策略 |
| `models` | `[]` | 发现界面显示的建议模型目录；请求可透传任意模型 id |

### 动态配置

用户设置文档中的 `llm-vmlx:` 部分可覆盖任意字段，无需重启。基础 URL 每次操作时从 `$VMLX_BASE_URL` 优先解析，再回退到配置。

### 思维模式

vMLX 内置 `<think>` 块解析器，可在流式输出前提取推理内容。对 QwQ、DeepSeek-R1、Qwen3-thinking 等推理模型，请设置 `enableThinking: true`；普通对话模型保持默认关闭。harness 将提取的推理内容渲染为会话日志中的 `ReasoningBlock`。

### JANG 模型

来自 [HuggingFace 上 JANGQ-AI](https://huggingface.co/JANGQ-AI) 的 JANG 自适应混合精度模型，在相同模型体积下比标准 MLX 量化具有更高精度。直接将其 repo id 作为模型 id 传入：

```yaml
models:
  - id: JANGQ-AI/DeepSeek-V3-0324-JANG_4M
    name: DeepSeek V3 JANG 4M
    contextWindow: 131072
  - id: JANGQ-AI/Qwen3.5-Coder-Rerank-397B-A27B-JANG_2L
    name: Qwen3.5 Coder 397B JANG 2L
    contextWindow: 131072
```

### 多 Mac 分布式推理

对于超出单台 Mac RAM 的模型，vMLX 支持跨多台 Mac 的流水线并行。插件照常连接协调 Mac 的端点；分布式集群对插件透明。

```sh
# Worker Macs:
vmlx-worker --secret mysecret

# Coordinator Mac (runs the harness):
vmlx serve JANGQ-AI/Qwen3.5-Coder-Rerank-397B-A27B-JANG_2L \
  --distributed --cluster-secret mysecret
```

---

<a id="understand-the-implementation"></a>
## 了解实现

插件包含三个源文件及入口点：

| 文件 | 职责 |
|---|---|
| `src/types.ts` | vMLX 电路类型（请求、响应块、用量） |
| `src/sse.ts` | SSE 字节流解码器，基于 `eventsource-parser` |
| `src/translate.ts` | 电路块 → harness `StreamChunk` 转换 |
| `src/serialize.ts` | harness 消息 → vMLX 电路请求序列化 |
| `src/adapter.ts` | `VmlxAdapter extends LlmAdapter`，fetch + 流生命周期 |
| `src/index.ts` | Cordis 插件绑定（`apply`、`Config`、`name`、`inject`） |

`VmlxAdapter.stream()` 每次调用解析一次连接信息，fetch vMLX 端点，并将 SSE 主体经 `parseSse` → `translate` → harness `StreamChunk` 序列输出。空闲看门狗在 `streamIdleTimeoutMs` 内无数据时触发 `TIMEOUT`。非 2xx 响应映射为稳定的 `LlmError` 错误码（`AUTH`、`RATE_LIMIT`、`INVALID_REQUEST`、`HTTP_<status>`）。

---

<a id="further-exploration"></a>
## 延伸探索

- [vMLX 仓库](https://github.com/jjang-ai/vmlx) — 服务器、特性、模型列表、JANG 量化
- [HuggingFace JANGQ-AI](https://huggingface.co/JANGQ-AI) — 预量化 JANG 模型
- [HuggingFace mlx-community](https://huggingface.co/mlx-community) — 标准 MLX 量化模型
- [dsh-llm-deepseek](../llm-deepseek/README.zh.md) — 直连抓取适配器模式参考实现
- [添加 LLM 适配器](../../../docs/cookbook/adding-an-llm-adapter.zh.md) — 适配器协议要求

---

<a id="model-experience"></a>
## 模型体验

### 请求上下文与条件

#### 模型所见内容

文本消息、系统提示、工具 Schema 和工具结果以标准 OpenAI chat-completions 格式序列化后发送给 vMLX。本适配器不支持图像内容；包含图像的请求将抛出 `UNSUPPORTED_CONTENT`。

启用 `enableThinking: true` 时，请求携带 `enable_thinking: true`，指示 vMLX 激活内置的 `<think>` 块提取器。提取的推理内容以 `reasoning_content` delta 形式到达，并以 `ReasoningBlock` 形式存储在会话日志中，与可见的 `TextBlock` 响应相互独立。

#### Token 效果

直接：组装提示和响应中的每个 token 均被计数。使用量在流结束时通过 vMLX `usage` 对象返回；当 vMLX 报告前缀缓存命中时，`inputTokens` 中会减去命中 token 数，以维持 harness 的不重叠计数约定。

#### KV 缓存效果

vMLX 的 L1（内存）和 L2（磁盘）缓存在 vMLX 服务器内部运行，对 harness 透明。缓存状态在同一模型会话的请求间保持。当发生前缀命中时，vMLX 通过 `prompt_tokens_details.cached_tokens` 报告缓存 token 数。

---

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与待办工作

- **仅支持文本输入** — 图像内容抛出 `UNSUPPORTED_CONTENT`。如需 vMLX 视觉支持，请在 `src/serialize.ts` 中添加 base64 内联图像。
- **单一路由** — 插件仅注册一个 `vmlx` 路由。如需同时服务多个 vMLX 实例（不同端口或模型），需要多个插件条目并分别配置 `id` 和 `config.baseURL`。
- **仅支持 macOS** — vMLX 需要 Apple Silicon；插件本身与平台无关，通过 HTTP 连接，但服务器须正在运行。
- **无模型 id 校验** — 未编目的模型 id 直接透传给 vMLX；错误 id 将在 HTTP 层以 `INVALID_REQUEST` 报错，而非在插件加载时。
