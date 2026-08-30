# Agent Note: OpenHands subagent backend

Status: implemented

English | [中文](2026-08-30-openhands-subagent-backend.zh.md)

## Problem

The named [`ctx.subagents`](2026-06-21-subagent-capability-seam.md) registry already routes one-shot delegations to the real Codex and Claude Code products ([product-provider Agent Note](2026-08-04-claude-code-and-codex-subagent-backends.md)), but it has no first-party route to [OpenHands](https://github.com/OpenHands/OpenHands). OpenHands is a Python product: its agent loop cannot load in the Node Host, and its official automation surface is the `openhands` CLI's headless mode, which streams OpenHands SDK events as JSONL on stdout and auto-approves every child action by product decision. A route must hand that CLI one self-contained task, let it work in the parent Session's workspace, return a final answer or an explicit failure or cancellation, and leave no managed CLI process behind — without the Bundle being able to pin the product the way the Codex and Claude Code Bundles pin theirs.

## Decision

`@deepseek-ai/dsh-subagent-openhands` registers a Profile-named one-shot provider (default `openhands`) that spawns the operator-installed CLI as `openhands --headless --json --exit-without-confirmation --task <text>` in the parent Session cwd, through `dsh-subprocess` with the credential-scrubbed environment plus an explicit overlay. The provider reports `inheritsParentContext: false`, advertises no optional start capabilities, and composes with the same named-instance, tool-binding, one-shot Job, and minimal-diagnostics decisions as its product siblings; this note owns only the OpenHands-specific protocol and lifecycle facts.

### The wire and the completion rule

The CLI emits newline-delimited OpenHands SDK events plus documented plain-text status lines. The provider's wire keeps exactly three facts: the last non-empty agent `MessageEvent` text, the terminal `ActionEvent` carrying a `FinishAction` and its optional message, and the last `AgentErrorEvent` scaffold error text. Observation, state-update, condensation, and plain-text lines carry no fact the settlement needs. A run completes only on a clean process exit with a recorded `FinishAction` and a non-empty answer, preferring the `FinishAction` message and falling back to the last agent message; every other outcome — clean exit without a terminal finish, non-zero exit, signal exit, or process-owner rejection — settles as `error` with the product, stage, fixed category, and observed process outcome, appending the safe scaffold error text when the stream supplied one. Cancellation terminates the process tree — the headless CLI has no interactive interrupt — and settles as `aborted`.

### Distribution and configuration

Unlike the Codex and Claude Code Bundles, this Bundle cannot pin the product: the CLI is an external Python tool (`uv tool install openhands --python 3.12`), so the provider spawns a configured `command` (default `openhands`) resolved from the child environment's `PATH` and never downloads, substitutes, or falls back to another executable; a missing CLI fails at the spawn boundary. The Bundle registers only the dormant provider. An optional `model` is a LiteLLM slug applied through the CLI's documented environment override mode (`LLM_MODEL` plus `--override-with-envs`), which also switches stored settings onto the supplied `LLM_*` environment, so the deployment supplies `env.LLM_API_KEY` (and optionally `env.LLM_BASE_URL`) whenever it configures a model. The provider always sets `OPENHANDS_SUPPRESS_BANNER=1` so stdout stays a clean JSONL stream. Headless always-approve is a product fact the provider documents rather than a mode it selects; the parent's sandbox and approval axes remain the enforced permission boundary.

## Testing

Package tests drive the full lifecycle against a scripted subprocess handle: task admission (text-only, non-empty, single-argument size ceiling), argv and environment composition with and without a model, every settlement category, cancellation and idempotent disposal, overlapping runs, spawn and startup rollback, stderr forwarding with contained host-write failures, and per-file 100% coverage. A Loader composition e2e loads the Bundle default plus two named instances and their delegation tools through the real Cordis loader with an empty `PATH`, proving installation registers providers without probing for the product. The credentialed tier is deferred: this environment has no OpenHands CLI or external key, and the CLI itself owns model access.

## Alternatives considered

### Why not `dsh-subagent-acp` with `openhands acp`?

The ACP provider can already drive an arbitrary stdio agent, including the CLI's IDE-oriented ACP mode, with hand-written `command` and `args`. That route imposes generic ACP session semantics and manual wiring, and it does not own the product's documented automation surface: headless JSONL admission, banner suppression, the SDK event vocabulary's completion rule, and the environment override mode. A dedicated provider gives those facts one owner while the ACP provider stays the escape hatch for every other peer.

### Why not the OpenHands Python SDK in-process?

The Host is a Node process; the SDK is Python. An in-process route would need a Python runtime bridge inside a one-shot delegation, which is more moving parts than the product's own CLI contract for no additional guarantee.

### Why not a task file instead of `--task`?

The CLI also accepts `-f <path>`, which would remove the single-argument ceiling, but it would make the provider an owner of task text on disk: a file to place outside the workspace, protect, and clean up on every settlement path. Delegation prompts are far below the ceiling; oversized tasks fail loudly instead.

### Why not a per-run model flag?

The CLI exposes no `--model`; its documented override path is the `LLM_MODEL` environment variable behind `--override-with-envs`. Inventing a different channel would misstate the product.

## Consequences

Users delegate to real OpenHands sessions through a Profile-configured tool with native OpenHands settings, authentication, and model routing intact; the parent never sees child reasoning, tool activity, or workspace diffs, and disposal reaches whole-tree quiescence through the shared subprocess owner. The costs: the Bundle cannot pin or verify the product version, so CLI drift lands on the spawn or settlement boundaries; headless auto-approve means the child executes without human confirmation inside whatever sandbox the parent enforces; the task travels as one argv element with a loud ceiling; and there is no continuation, progress stream, or access to the conversations the CLI persists under `~/.openhands`. Credentialed product evidence will arrive when an operator environment supplies the CLI and a key.
