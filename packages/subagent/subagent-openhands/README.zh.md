---
description: "面向用户与维护者的一次性 OpenHands subagent 提供方，用于选择产品后端、安装 Profile bundle 或配置无人值守的 OpenHands 委派。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-subagent-openhands

[English](README.md) | 中文

## 概述

`dsh-subagent-openhands` 注册由 Profile 命名、默认名称为 `openhands` 的 OpenHands subagent 提供方，它在发起委派的会话工作区中通过产品文档化的 headless JSONL 模式运行真实的 OpenHands CLI 子 agent。每次接受的运行提交一个自包含文本任务，并通过共享的 subagent 结果约定返回 agent 终止性 `FinishAction` 答案——或独立的安全失败诊断。该提供方作为可选的 Profile Bundle 发布，只注册休眠的提供方；OpenHands CLI 本身仍是独立安装的 Python 工具，其原生设置与身份验证继续是权威来源。OpenHands headless 模式总是自动批准自身动作，因此父级的沙箱策略是唯一的权限边界。当子 agent 应该是与父 harness 完全隔离的真实 OpenHands 会话时，选择它。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当委派应以父级工作区中的真实 OpenHands 会话运行时，挂载本提供方。常用路径是显式的：安装 OpenHands CLI，把 Bundle 安装进 Profile，可选地配置提供方行，并通过委派工具行把它暴露给模型。

### 前置条件

Bundle 不携带产品本体。使用 Python 3.12+ 安装官方 CLI，并在首次委派前验证；提供方从子环境 的 `PATH` 中启动配置的 `command`（默认 `openhands`），绝不下载或替换载荷。

```sh
uv tool install openhands --python 3.12
openhands --version
```

### 安装 Bundle

把包安装进目标 Profile，然后重启该 Profile。声明的补丁层只注册休眠的提供方，不启动任何 OpenHands 进程。

```sh
dsh plugin --profile <name> add @deepseek-ai/dsh-subagent-openhands
dsh plugin --profile <name> remove @deepseek-ai/dsh-subagent-openhands
dsh --profile <name>
```

移除包会在下一次 Profile 启动时收回提供方。安装控制的是 Host 可用性，而不是模型权限：模型只能通过你组装的委派工具行访问提供方。

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `providerName` | `openhands` | `ctx.subagents` 上的非空注册名；每个挂载实例需要唯一值 |
| `command` | `openhands` | 官方 CLI 的非空可执行名，从子环境 `PATH` 解析 |
| `model` | 原生 OpenHands 设置 | 可选的非空 LiteLLM slug，对该实例的每次运行固定 |
| `env` | `{}` | 叠加在凭据清洗后的父环境之上的显式 CLI 环境 |
| `disposeGraceMs` | `3000` | 共享进程树属主的终止分级之间的宽限 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-subagent-openhands)是每个接受字段及其 JSDoc 的详尽来源。凭据形态的环境变量在显式 `env` 叠加之前被移除，因此传给子级的 API key 必须在那里提供。省略 `model` 时 CLI 的 `~/.openhands` 设置保持权威；配置 `model` 会通过 CLI 文档化的环境覆盖模式应用，该模式同时把存储设置切换到所提供的 `LLM_*` 环境——此时请提供配套的 `env.LLM_API_KEY`（以及可选的 `env.LLM_BASE_URL`）。提供方不检查或改写设置文件，不管理 OpenHands 登录状态，也不回退到其他可执行文件。

### 暴露工具

每个委派工具行命名一个提供方并需要自己的 `toolName`，因此模型看到的是静态工具而非动态提供方选择器。

```yaml
- id: jobs
  name: '@deepseek-ai/dsh-jobs-local'
- id: tool-jobs
  name: '@deepseek-ai/dsh-tool-jobs'
- id: tool-subagent-openhands
  name: '@deepseek-ai/dsh-tool-subagent'
  config:
    provider: openhands
    toolName: subagent_openhands
    backgroundMode: one-shot
    maxDepth: provider-managed
```

`one-shot` 策略让省略或为 `false` 的 `run_in_background` 调用保持前台，而显式 `true` 返回父级持有的 Job id，供 `job_output` 或 `job_kill` 使用。

### 你会得到什么

前台调用给模型 OpenHands 的终止性答案，或失败运行时带停止原因与可选安全诊断的错误。后台调用先返回 Job id；通用 job 控件随后投递完成通知，并通过 `job_output` 暴露相同的最终答案或失败状态。OpenHands 的推理、工具活动、中间消息与工作区差异绝不进入父会话；CLI stderr 转发给 Host 的 stderr 供运维查看。

### 失败与恢复

缺失 CLI、不可用的 `command`、或 OpenHands 首次运行设置提示，会在启动边界失败或以带观察到的退出码与安全脚手架错误细节的 `product-error` 结果失败；没有回退可执行文件。原始产品文本不会进入模型可见输出或诊断。被取消的运行结算为 `aborted`，销毁通过共享 subprocess 属主终止整个 CLI 进程树。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部 —— 点击展开</summary>

本节解释提供方如何驱动真实的 OpenHands CLI 子进程，以及可观察行为的来源；完整约定见[使用本包](#use-this-package)。

### 设计概念

- **每次委派一个全新 headless 运行。** 每次运行在父会话 cwd 中启动 `openhands --headless --json --exit-without-confirmation --task <文本>`，读取 JSONL 事件流直至结束并随进程退出；没有续聊、恢复或池化。
- **原生设置权威。** 仅有的查询级覆盖是可选 `model`（通过文档化的环境覆盖模式应用）与显式 `env` 叠加；提供方绝不编辑 `~/.openhands`。
- **设计上无人值守。** OpenHands headless 模式按产品决策以 always-approve 运行；提供方加入 banner 抑制变量使 stdout 保持纯 JSONL 流，而取消由进程树终止承担，因为 CLI 没有交互式中断。

### 源码地图

| 文件 | 角色 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：配置 schema、提供方注册 |
| [`src/run.ts`](src/run.ts) | headless CLI 生命周期、结果分类与拆除 |
| [`src/wire.ts`](src/wire.ts) | 基于 OpenHands SDK 事件词汇表的 JSONL 事件读取器 |
| [`cordis.patch.yml`](cordis.patch.yml) | 注册休眠提供方的 Profile 补丁层 |

### 运行流程

一次 start 只接受位于单参数大小上限之内的非空文本块序列，从父会话推导子级 cwd，并通过共享 subprocess seam 以凭据清洗后的环境加显式叠加启动。wire 读取换行分隔的 SDK 事件，保留最后一个非空 agent `MessageEvent` 文本、携带 `FinishAction` 及其可选消息的终止性 `ActionEvent`、以及最后一条 `AgentErrorEvent` 脚手架文本；observation、状态更新与纯文本状态行不携带结算所需事实。运行只在干净退出且记录到终止性 finish 与非空答案时完成，并优先采用 `FinishAction` 消息。其他所有结果映射为命名生命周期阶段与观察进程结果的固定类别 `error` 诊断，事件流提供脚手架错误时附加。本地取消赢得结果竞争并映射为无失败诊断的 `aborted`。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够时阅读这些页面。它们从本提供方延伸到它接入的 seam 与兄弟产品提供方。

- [Subagent 子系统](../../../docs/subsystems/subagent.zh.md) —— 服务约定、提供方约定与终止结果语义。
- [dsh-subagent seam](../subagent/README.zh.md) —— 本提供方注册所在的注册表与 start API。
- [Codex subagent 提供方](../subagent-codex/README.zh.md) —— 基于官方 app-server 协议的兄弟产品后端。
- [OpenHands subagent 后端](../../../.agents/notes/implemented/feature/2026-08-30-openhands-subagent-backend.zh.md) —— 本提供方的设计记录。
- [生成的配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-subagent-openhands) —— 每个接受的配置字段及其源声明。

-----

<a id="model-experience"></a>
## 模型体验

### 子级请求

#### 模型看到什么

OpenHands 子级把独立文本任务作为一次全新 headless 会话接收。其工作区是父会话 cwd；选定的提供方实例固定配置的命令、可选模型与环境，而其他所有产品设置来自原生 OpenHands 配置。CLI 版本来自运维者自己的安装。

#### Token 影响

子级为独立的 OpenHands 上下文与会话付费。子级 token 不进入父级上下文。

#### KV 缓存影响

与父级请求缓存无关。复用只取决于 OpenHands 自身的模型、指令、工具、原生设置与全新会话。

### 父级调度与结果（间接）

#### 模型看到什么

通过 `dsh-tool-subagent`，前台调用给父级 OpenHands 的终止性答案，或非完成结果时带停止原因与可选安全诊断的错误。该诊断命名产品、生命周期阶段、固定类别与观察到的进程结果，并在事件流提供时附加安全脚手架错误文本，不复制原始产品输出、工具输入或环境值。后台调用先返回 Job id；通用 job 控件随后投递完成通知，通过 `job_output` 暴露相同的最终答案或失败状态细节，并允许 `job_kill` 请求取消。OpenHands 的推理、工具活动、中间消息、stderr、工作区差异、用量、产品 id 与原始协议载荷不会复制进父会话。

#### Token 影响

前台输入增长所保留的最终答案或错误。后台输入还包括启动确认、完成通知与任何 `job_output`、`job_kill` 或后续状态结果；子级 token 仍不进入父级上下文。本提供方自身不添加父级工具 schema。

#### KV 缓存影响

只追加：前台在可复用父级前缀之后添加一个结果，后台追加 Job 确认、通知与后续控制或收集结果。后台调度可能添加通知驱动的回合，但没有任何消息改写先前前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制界定了本提供方何时不合适或需要特别运维关注。它们是当前包约束，而不是一般性的 OpenHands 对比或任务积压。

- **每次运行一个全新进程** —— 没有续聊、恢复、池化、进度流，也无法访问 CLI 持久化在 `~/.openhands/conversations` 下的 OpenHands 会话。
- **headless 自动批准是产品事实** —— OpenHands headless 模式总是自动批准子级动作；父级的沙箱与审批轴仍是唯一被强制的权限边界。
- **任务以单参数传递** —— CLI 只通过 `--task` 接受任务，超过单参数上限的委派会响亮失败而不是降级。
- **没有首次运行引导** —— 未配置的 CLI（缺失 LLM 设置且未提供 key）以 `product-error` 结果暴露；完成 `openhands` 设置或显式提供 `env.LLM_*`。
- **静态实例选择** —— Profile 行固定提供方名、命令、可选模型与工具绑定；调用不能动态选择或更改提供方或模型，且每个暴露的工具需要唯一 `toolName`。

-----

<a id="dev-note"></a>
### 开发备注

无。
