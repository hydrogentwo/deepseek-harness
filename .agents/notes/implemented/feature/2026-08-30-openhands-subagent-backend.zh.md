# Agent Note: OpenHands subagent backend

Status: implemented

[English](2026-08-30-openhands-subagent-backend.md) | 中文

## 问题

命名的 [`ctx.subagents`](2026-06-21-subagent-capability-seam.zh.md) 注册表已经把一次性委派路由到真实的 Codex 与 Claude Code 产品（[产品提供方 Agent Note](2026-08-04-claude-code-and-codex-subagent-backends.zh.md)），但没有通往 [OpenHands](https://github.com/OpenHands/OpenHands) 的一方路由。OpenHands 是 Python 产品：它的 agent 循环无法加载进 Node Host，而其官方自动化面是 `openhands` CLI 的 headless 模式——在 stdout 上以 JSONL 流式输出 OpenHands SDK 事件，并按产品决策自动批准子级动作。这样一条路由必须交给该 CLI 一个自包含任务，让它在父会话工作区中工作，返回最终答案或显式的失败/取消，并且不遗留任何受管 CLI 进程——同时 Bundle 无法像 Codex 与 Claude Code Bundle 锁定各自产品那样锁定它。

## 决策

`@deepseek-ai/dsh-subagent-openhands` 注册由 Profile 命名的一次性提供方（默认 `openhands`），在父会话 cwd 中通过 `dsh-subprocess` 以凭据清洗后的环境加显式叠加，启动运维者安装的 CLI：`openhands --headless --json --exit-without-confirmation --task <文本>`。该提供方报告 `inheritsParentContext: false`，不宣告任何可选 start 能力，并与产品兄弟一样遵循命名实例、工具绑定、一次性 Job 与最小诊断等决策；本 Note 只拥有 OpenHands 特有的协议与生命周期事实。

### wire 与完成规则

CLI 输出换行分隔的 OpenHands SDK 事件，外加文档化的纯文本状态行。提供方的 wire 只保留三个事实：最后一个非空 agent `MessageEvent` 文本、携带 `FinishAction` 及其可选消息的终止性 `ActionEvent`、以及最后一条 `AgentErrorEvent` 脚手架错误文本。observation、状态更新、condensation 与纯文本行不携带结算所需事实。一次运行只在进程干净退出且记录到 `FinishAction` 与非空答案时完成，优先采用 `FinishAction` 消息并回退到最后一条 agent 消息；其他所有结果——无终止性 finish 的干净退出、非零退出、信号退出、或进程属主拒绝——结算为带产品、阶段、固定类别与观察进程结果的 `error`，事件流提供时附加安全脚手架错误文本。取消会终止进程树——headless CLI 没有交互式中断——并结算为 `aborted`。

### 分发与配置

与 Codex 和 Claude Code Bundle 不同，本 Bundle 无法锁定产品：CLI 是外部 Python 工具（`uv tool install openhands --python 3.12`），因此提供方启动从子环境 `PATH` 解析的配置 `command`（默认 `openhands`），绝不下载、替换或回退到其他可执行文件；缺失 CLI 在启动边界失败。Bundle 只注册休眠的提供方。可选 `model` 是 LiteLLM slug，通过 CLI 文档化的环境覆盖模式（`LLM_MODEL` 加 `--override-with-envs`）应用，该模式同时把存储设置切换到所提供的 `LLM_*` 环境，因此配置了 model 的部署须提供 `env.LLM_API_KEY`（以及可选的 `env.LLM_BASE_URL`）。提供方总是设置 `OPENHANDS_SUPPRESS_BANNER=1` 使 stdout 保持纯 JSONL 流。headless 总是自动批准是提供方记录而非选择的产品事实；父级的沙箱与审批轴仍是被强制的权限边界。

## 测试

包测试以脚本化子进程句柄驱动完整生命周期：任务准入（仅文本、非空、单参数大小上限）、有无 model 的 argv 与环境组合、每个结算类别、取消与幂等销毁、重叠运行、spawn 与启动回滚、stderr 转发与被包容的宿主写失败，以及逐文件 100% 覆盖。Loader 组合 e2e 以空 `PATH` 通过真实 Cordis loader 加载 Bundle 默认实例与两个命名实例及其委派工具，证明安装只注册提供方而不探测产品。凭据层暂缓：本环境没有 OpenHands CLI 或外部 key，且 CLI 自身拥有模型访问。

## 备选方案

### 为什么不用 `dsh-subagent-acp` 加 `openhands acp`？

ACP 提供方已经可以驱动任意 stdio agent，包括 CLI 面向 IDE 的 ACP 模式，只需手写 `command` 与 `args`。该路线套用通用 ACP 会话语义并需要手工接线，而且不拥有产品文档化的自动化面：headless JSONL 准入、banner 抑制、SDK 事件词汇表的完成规则、以及环境覆盖模式。专用提供方让这些事实有一个唯一属主，而 ACP 提供方仍是所有其他 peer 的逃生通道。

### 为什么不在进程内使用 OpenHands Python SDK？

Host 是 Node 进程；SDK 是 Python。进程内路线需要一次性委派内部的 Python 运行时桥，相较产品自身 CLI 约定是更多活动部件却无额外保证。

### 为什么不用任务文件而用 `--task`？

CLI 也接受 `-f <路径>`，它能移除单参数上限，但会使提供方成为磁盘上任务文本的属主：需要在工作区之外放置、保护并在每条结算路径上清理一个文件。委派提示远低于上限；超限任务响亮失败即可。

### 为什么没有逐运行 model 标志？

CLI 没有 `--model`；其文档化的覆盖路径是 `--override-with-envs` 之后的 `LLM_MODEL` 环境变量。发明另一条通道会错误表述产品。

## 后果

用户通过 Profile 配置的工具把任务委派给真实 OpenHands 会话，保留原生 OpenHands 设置、身份验证与模型路由；父级永远不会看到子级推理、工具活动或工作区差异，销毁通过共享 subprocess 属主达到整树静默。代价：Bundle 无法锁定或验证产品版本，CLI 漂移落在启动或结算边界；headless 自动批准意味着子级在父级强制的沙箱内执行而无需人工确认；任务以单个 argv 元素传递并带响亮上限；没有续聊、进度流，也无法访问 CLI 持久化在 `~/.openhands` 下的会话。凭据化产品证据将在运维环境提供 CLI 与 key 后补齐。
