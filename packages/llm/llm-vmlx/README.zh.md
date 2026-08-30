---
description: "面向用户与维护者的 vMLX chat-completions 适配器说明：配置自托管 Apple Silicon vMLX 服务器上的 vmlx 提供方路由。"
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-vmlx

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-llm-vmlx` 将 harness LLM 服务连接到本地的 [vMLX](https://github.com/jjang-ai/vmlx) 推理服务器：它拥有 `vmlx` 提供方路由，并把 vMLX 的 OpenAI 兼容 chat-completions SSE 翻译为 harness 的流式分片协议。借助它，组合可以流式调用 Apple Silicon 自托管 vMLX 服务器当前加载的模型，支持可配置的 thinking 与推理（reasoning）强度，并浏览一份建议性模型目录。连接事实——端点、目录、密钥、thinking 策略——按请求解析，因此编辑用户设置文档即可改变下一个请求，无需重启。vMLX 默认无需 API 密钥即可服务，因此该路由在可信的本地主机上可以无认证工作；若服务器以 `--api-key` 启动，也可配置密钥。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当组合需要流式调用同一台机器或可信局域网内自托管 vMLX 服务器上的模型时，挂载本插件。它注册唯一的 `vmlx` 路由，并按请求解析连接事实，因此一条组合配置加上可选的用户设置文档即可驱动整个适配器。

### 何时选用

当部署目标是本地 vMLX 服务器（`vmlx-engine serve <model>`，默认在 8000 端口提供 OpenAI 兼容接口）时，选择本适配器。当同一组合还需要通过 pi-ai 目录路由其他提供方或手工声明的网关时，选择 `dsh-llm-pi-ai`；调用 DeepSeek 官方 API 时选择 `dsh-llm-deepseek`。路由名互不冲突，三者可以并排挂载。若其他适配器注册了 `vmlx` 路由，将报 `DUPLICATE_ADAPTER` 错误。

### 最小配置

```yaml
- name: '@deepseek-ai/dsh-llm-vmlx'
  config:
    apiKeyEnv: VMLX_API_KEY      # optional; omit to reach an unsecured local server
    baseURL: http://127.0.0.1:8000/v1 # optional; $VMLX_BASE_URL then this default
    reasoningEffort: high        # optional; off | low | high | max
    maxTokens: 4096              # optional per-request output cap
```

请求以 `provider: vmlx` 选择路由；模型 id 原样传到线上，因此 vMLX 服务器当前服务的模型无需重新注册。省略 `models` 时，默认宣传 vMLX 开箱即用的唯一 `local` id，上下文窗口回退值为 8,192 token；显式列表会整体替换这些默认值，未列出的模型 id 仍可作为纯文本路由使用。客户端（包括模型发现工具）可以通过 `ctx.llm.listModels('vmlx')` 读取建议性条目；设置界面可以通过发现动作获取服务器权威的已服务模型 id——该动作以路由已存储的凭据（若已配置）查询 `GET {baseURL}/models`。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `apiKeyEnv` | 未设置 | 按请求解析的凭据引用（先经凭据缝，再回退环境变量）；未设置时不发送 `Authorization` 头 |
| `baseURL` | `http://127.0.0.1:8000/v1` | 端点基址；设置 `$VMLX_BASE_URL` 时优先 |
| `thinking` | 未设置 | 部署策略；`disabled` 将每个请求锁定为 `off` |
| `reasoningEffort` | 未设置 | 默认强度：`off`、`low`、`high` 或 `max`；未设置时遵循模型模板的默认 |
| `maxTokens` | `4,096` | 每次请求输出上限；模型自身上限与显式请求值优先 |
| `defaultContextWindow` | `8,192` | 无精确值模型的容量回退 |
| `models` | `local` | 供发现消费者查看的建议性目录 |
| `streamIdleTimeoutMs` | `300,000` | 单次流式读取等待提供方的最大空闲时间 |
| `retryPolicy` | normal，5 次重试 | 由 `dsh-llm-retry` 执行的提供方重试策略 |

生成的[配置目录](../../../docs/config-catalog.zh.md)是每个可接受字段及其 JSDoc 的详尽来源。

### Thinking 与推理强度

`reasoningEffort` 选择广告的默认强度。部署策略允许 thinking 时，精确模型元数据暴露有序的 `off`、`low`、`high`、`max` 四种强度。`low`、`high`、`max` 会启用 thinking 并序列化为 `reasoning_effort`，而 `off` 发送 `enable_thinking: false` 并省略该字段。不支持的取值会在网络 I/O 之前以 `UNSUPPORTED_REASONING_EFFORT` 失败；`thinking: disabled` 会在插件加载时拒绝任何非 `off` 强度。`purpose: 'session-title'` 的请求强制关闭 thinking，以便把输出留给可见的标题文本。任何地方都没有强度时，由模型模板自身的默认决定。

### 动态配置

连接事实在每次操作时通过可选的 settings 与 credentials 缝重新读取。用户设置文档中的 `llm-vmlx:` 段可覆盖任意字段而无需重启；快照若超出 schema 之外的约束，则保留上一次有效事实并记录失败。API 密钥与端点、空闲预算取自同一快照、按流调用解析，因此被拒绝的设置代不会贡献其中任何一项。重试策略是注册时捕获的唯一事实：当它解析出的值变化时，插件会在一个同步段内原地重新注册路由，因此不会有请求观察到空缺。

### 失败与恢复

非 2xx 响应以稳定代码失败：`AUTH`（401/403）、`RATE_LIMIT`（429）、`CONTEXT_WINDOW_EXCEEDED`（400 且含上下文窗口措辞）、`INVALID_REQUEST`（413）、`SERVER`（5xx），其余为 `HTTP_<status>`；`retry-after` 头与 `x-request-id`/`x-vmlx-request-id` 存在时会被透出。响应前传输失败抛 `TRANSPORT`，调用方中止抛 `ABORTED`，流空闲超时抛 `TIMEOUT`。协议违规抛 `STREAM_CLOSED` 或 `MALFORMED_RESPONSE`；以 `stop` 结束但没有内容块时变成 `EMPTY_RESPONSE`，默认重试策略会重试。任何地方都找不到密钥时以 `MISSING_CREDENTIAL` 失败；凭据格式错误以 `INVALID_CREDENTIAL` 失败，并指出需要修复的引用——绝不泄露密钥的任何部分。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部——点击展开</summary>

本部分解释适配器背后的设计；可观察行为在[使用本包](#use-this-package)中完整覆盖。

### 设计理念

插件建立在一个显式解析步骤和一个注册事实上。`resolveAdapterOptions()` 是从原始配置到已验证连接事实的唯一路径；适配器通过 thunk 每次操作重新读取这些事实——基址、目录、请求默认值、空闲预算都会在下一个请求生效，而在途的流保持其开始时的事实。注册时捕获的唯一事实是重试策略：当它解析出的值变化时，插件会在一个同步注册段内原地重新注册路由，因此不会有请求观察到空缺。可选的 API 密钥按调用通过凭据缝解析，环境变量作为回退平面；引用未设置意味着完全不发送 `Authorization` 头——这是可信本地服务器的常态。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`Config` schema、按请求解析、settings 与 credentials 接线、模型发现 |
| [`src/adapter.ts`](src/adapter.ts) | `VmlxAdapter`：模型解析、带空闲超时的 fetch 流、失败分类 |
| [`src/serialize.ts`](src/serialize.ts) | 线上序列化：thinking 默认值、工具消息、纯文本图片投影 |
| [`src/sse.ts`](src/sse.ts) | 面向直接 `fetch` 流的 `eventsource-parser` SSE 分帧 |
| [`src/translate.ts`](src/translate.ts) | 将 SSE 载荷翻译为 harness `StreamChunk` 值 |
| [`src/discovery.ts`](src/discovery.ts) | 供设置界面使用的 `GET {baseURL}/models` 列表 |
| [`src/types.ts`](src/types.ts) | 上述模块共享的线上级类型 |

### 线上流程

一次 `stream()` 调用通常产生一次聊天请求：解析确定的请求事实，以共享归属信息（模型输入之外）请求 `{baseURL}/chat/completions`，再把 SSE 流翻译为 harness 协议。每次聊天调用都携带稳定的匿名用户 id；配置了凭据时还携带 `Authorization: Bearer <key>`。推理历史在推理轮中逐字回传，工具结果以独立的 `role: 'tool'` 消息传递，缓存读取记账把 vMLX 的 `prompt_tokens_details.cached_tokens` 映射进 harness 用量。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级契约不够用时，阅读以下页面。它们从服务契约走向兄弟适配器、重试执行器与共享类型。

- [dsh-llm 服务](../llm/README.zh.md) — 本适配器注册于其上的提供方中立服务。
- [llm-deepseek 适配器](../llm-deepseek/README.zh.md) — 支持 thinking、图片与请求扩展的 DeepSeek 官方适配器。
- [llm-pi-ai 适配器](../llm-pi-ai/README.zh.md) — 服务其他提供方与手工声明网关的库后端适配器。
- [LLM 流式子系统](../../../docs/subsystems/llm-streaming.zh.md) — `StreamChunk` 协议与适配器契约。
- [llm-retry](../llm-retry/README.zh.md) — 应用本适配器 `retryPolicy` 的重试执行器。
- [强制应用归属头](../../../.agents/notes/implemented/architecture/2026-06-21-mandatory-app-attribution-headers.zh.md) — 每个提供方请求携带的身份信息。

-----

<a id="model-experience"></a>
## 模型体验

### vMLX 请求

#### 模型看到的内容

所选 vMLX 模型接收 harness 系统提示、消息历史、工具 schema、停止序列与调用配置（`maxTokens`、`reasoningEffort`、`temperature`），不含适配器自撰的提示散文。由于本第一版适配器只服务文本模型，持久图片历史会被投影为确定性的文本占位符，例如 `` `[image omitted because this model accepts text only; ...]` ``；会话日志保留原始引用。上一助教轮次的推理内容会以 `reasoning_content` 逐字回传（无论该轮是否调用过工具），`enable_thinking`/`reasoning_effort` 字段携带解析后的 thinking 策略。

#### Token 影响

提供方分词决定精确的文本输入。适配器把图片投影为稳定的占位文本，并把工具结果作为独立的 `role: 'tool'` 消息发送，因此模型只为占位文本付费，绝不支付图片 token。推理回传会把每个推理轮的思维链带入后续请求。当服务器提供 `prompt_tokens_details.cached_tokens` 时，会报告缓存读取用量。`totalTokens` 是 `prompt_tokens + completion_tokens` 的精确总和；若提供的 `total_tokens` 不一致则省略。

#### KV 缓存影响

未变化的组装前缀有资格复用 vMLX 缓存，本适配器会在用量中报告。确定性图片占位符让历史在相同请求间保持字节稳定，但提示、schema、历史、模型路由或推理回传的变化都可能从第一个受影响 token 起阻止复用；推理回传在每个推理轮都会追加。服务端缓存可用性与逐出不在本包契约之内。

### vMLX 响应

#### 模型看到的内容

推理、文本与原始字符串工具参数被翻译为 harness 分片，供主循环记录与组装。

#### Token 影响

生成 token 遵循请求记录的推理强度与 `maxTokens`；只有主循环保留的块会影响后续输入。

#### KV 缓存影响

主循环保留的响应块追加到下一个请求，并保留其更早的可复用前缀；被丢弃的块没有后续缓存影响。更换提供方或模型会选择不同的缓存域。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>


以下限制界定了适配器的边界与未来工作的起点。它们是当前包的约束，而非对 vMLX 的泛泛比较或任务积压。

- **仅文本请求** — 图片块被投影为确定性文本占位符，而不是以 `image_url` 部分发送；视觉模型与图像生成留待未来的适配器版本。
- **无请求扩展** — 与 `dsh-llm-deepseek` 不同，本适配器不定义类似 `dsh.llm.requestExtensions` 的缝；除 `enable_thinking`/`reasoning_effort` 之外的 vMLX 专用顶层字段不会准备。
- **`tool_choice` 未映射** — 不属于核心词汇（与 pi-ai 孪生共享）。
- **请求使用原生 `fetch`，而非 `@cordisjs/plugin-http`** — 没有共享代理或拦截配置。
- **目录仅作建议** — vMLX 常在 `/models` 列表中省略容量信息，因此未知 id 的 `contextWindow`/`maxTokens` 回退到静态目录默认值（`8,192`/`4,096`）。
- **默认无认证** — 省略 `apiKeyEnv` 时不发送 `Authorization` 头；需要密钥的部署必须配置引用，并以 `--api-key` 启动 vMLX。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

本开发注记是非权威的工作上下文：未决方向与维护者笔记。已发布行为与已接受的理由见上文各节、包代码及所链接的 Agent Notes。

- `off` 推理强度绝不会以 `reasoning_effort: 'off'` 的形式上线；它序列化为 `enable_thinking: false` 并省略该字段，从而对拒绝未知强度取值的服务器保持线上拼写有效。
- `enable_thinking`/`reasoning_effort` 遵循 vMLX 接受的 DeepSeek 风格请求扩展；若上游 vMLX 改用其他 thinking 契约，只需修改 `src/serialize.ts` 中的映射。

</details>
