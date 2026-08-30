---
description: "The one-shot OpenHands subagent provider for users and maintainers choosing a product backend, installing a Profile bundle, or configuring an unattended OpenHands delegation."
kind: "package-bundle"
---

# @deepseek-ai/dsh-subagent-openhands

English | [中文](README.zh.md)

## Summary

`dsh-subagent-openhands` registers a Profile-named OpenHands subagent provider (default `openhands`) that runs a real OpenHands CLI child in the delegating session's workspace through the product's documented headless JSONL mode. Each accepted run submits one self-contained text task and returns the agent's terminal `FinishAction` answer — or a separate safe failure diagnostic — through the shared subagent result contract. The provider ships as an optional Profile Bundle that registers only the dormant provider; the OpenHands CLI itself stays an independently installed Python tool, and its native settings and authentication remain authoritative. Headless OpenHands always auto-approves its own actions, so the parent's sandbox policy is the only permission boundary. Choose it when the child should be a genuine OpenHands session, fully isolated from the parent harness.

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

Mount this provider when a delegation should run as a real OpenHands session in the parent's workspace. The common path is explicit: install the OpenHands CLI, install the Bundle into a Profile, optionally configure the provider row, and expose it to the model through a delegation tool row.

### Prerequisites

The Bundle does not carry the product. Install the official CLI with Python 3.12+ and verify it before the first delegation; the provider spawns the configured `command` (default `openhands`) from the child environment's `PATH` and never downloads or substitutes a payload.

```sh
uv tool install openhands --python 3.12
openhands --version
```

### Installing the Bundle

Install the package into the target Profile, then restart that Profile. The declared patch layer registers only the dormant provider and starts no OpenHands process.

```sh
dsh plugin --profile <name> add @deepseek-ai/dsh-subagent-openhands
dsh plugin --profile <name> remove @deepseek-ai/dsh-subagent-openhands
dsh --profile <name>
```

Removing the package withdraws the provider on the next Profile start. Installation controls Host availability, not model permission: the model can only reach the provider through a delegation tool row you compose.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `providerName` | `openhands` | Non-empty registry name on `ctx.subagents`; each mounted instance needs a unique value |
| `command` | `openhands` | Non-empty executable for the official CLI, resolved from the child environment's `PATH` |
| `model` | native OpenHands settings | Optional non-empty LiteLLM slug fixed for every run from this provider instance |
| `env` | `{}` | Explicit CLI environment layered over the credential-scrubbed parent environment |
| `disposeGraceMs` | `3000` | Grace between the shared process-tree owner's termination tiers |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-subagent-openhands) is the exhaustive source for every accepted field and its JSDoc. Credential-shaped ambient variables are removed before the explicit `env` overlay, so an API key intended for the child must be supplied there. An omitted `model` leaves the CLI's `~/.openhands` settings authoritative; a configured `model` applies it through the CLI's documented environment override mode, which also switches stored settings onto the supplied `LLM_*` environment — supply the matching `env.LLM_API_KEY` (and optionally `env.LLM_BASE_URL`) in that case. The provider does not inspect or rewrite the settings file, manage OpenHands login state, or fall back to another executable.

### Exposing the tool

Each delegation tool row names one provider and needs its own `toolName`, so the model sees static tools rather than a dynamic provider selector.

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

The `one-shot` policy keeps omitted or `false` `run_in_background` calls in the foreground, while explicit `true` returns a parent-owned Job id for `job_output` or `job_kill`.

### What you get

A foreground call gives the model the terminal OpenHands answer, or an error with the stop reason and optional safe diagnostic for a failed run. A background call first returns a Job id; the generic job controls later deliver a completion notice and expose the same final answer or failed status through `job_output`. OpenHands reasoning, tool activity, intermediate messages, and workspace diffs never enter the parent session; CLI stderr is forwarded to the Host's stderr for operators.

### Failure and recovery

A missing CLI, an unusable `command`, or a first-run OpenHands setup prompt fails the delegation at the spawn boundary or as a `product-error` result with the observed exit code and any safe scaffold error detail; there is no fallback executable. The original product text stays out of model-visible output and diagnostics. A cancelled run settles as `aborted`, and disposal terminates the whole CLI process tree through the shared subprocess owner.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the provider drives a real OpenHands CLI child and where the observable behavior comes from; the full contract lives in [Use this package](#use-this-package).

### Design concept

- **One fresh headless run per delegation.** Every run spawns `openhands --headless --json --exit-without-confirmation --task <text>` in the parent Session cwd, reads the JSONL event stream to completion, and exits with the process; there is no continuation, resume, or pooling.
- **Native settings are authoritative.** The only query-level overrides are the optional `model` (applied through the documented environment override mode) and the explicit `env` overlay; the provider never edits `~/.openhands`.
- **Unattended by design.** OpenHands headless mode runs the agent in always-approve mode by product decision; the provider adds the banner-suppression variable so stdout stays a clean JSONL stream, and cancellation owns process-tree termination because the CLI has no interactive interrupt.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: config schema, provider registration |
| [`src/run.ts`](src/run.ts) | The headless CLI lifecycle, result classification, and teardown |
| [`src/wire.ts`](src/wire.ts) | The JSONL event reader over the OpenHands SDK event vocabulary |
| [`cordis.patch.yml`](cordis.patch.yml) | The Profile patch layer that registers the dormant provider |

### Run flow

A start accepts only a non-empty sequence of text blocks within a single-argument size ceiling, derives the child cwd from the parent session, and spawns through the shared subprocess seam with a credential-scrubbed environment plus the explicit overlay. The wire reads newline-delimited SDK events, keeping the last non-empty agent `MessageEvent` text, the terminal `ActionEvent` carrying a `FinishAction` and its optional message, and the last `AgentErrorEvent` scaffold text; observation, state-update, and plain-text status lines carry no fact the settlement needs. The run resolves only on a clean exit with a recorded terminal finish and a non-empty answer, preferring the `FinishAction` message. Every other outcome maps to a fixed-category `error` diagnostic naming the lifecycle stage and observed process outcome, with the scaffold error appended when the stream supplied one. Local cancellation wins the result race and maps to `aborted` without a failure diagnostic.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from this provider to the seam it plugs into and the sibling product providers.

- [Subagent subsystem](../../../docs/subsystems/subagent.md) — the service contract, provider contract, and terminal result semantics.
- [dsh-subagent seam](../subagent/README.md) — the registry and start API this provider registers on.
- [Codex subagent provider](../subagent-codex/README.md) — the sibling product backend over the official app-server protocol.
- [OpenHands subagent backend](../../../.agents/notes/implemented/feature/2026-08-30-openhands-subagent-backend.md) — the design record for this provider.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-subagent-openhands) — every accepted config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

### Child request

#### What the model sees

The OpenHands child receives the standalone text task as one fresh headless conversation. Its workspace is the parent Session cwd; the selected Provider instance fixes the configured command, optional model, and environment, while every other product setting comes from native OpenHands configuration. The CLI version comes from the operator's own installation.

#### Token effect

The child pays for an independent OpenHands context and conversation. Child tokens do not enter the parent's context.

#### KV Cache effect

Independent of the parent request cache. Reuse depends only on OpenHands's own model, instructions, tools, native settings, and fresh conversation.

### Parent scheduling and results, indirectly

#### What the model sees

Through `dsh-tool-subagent`, a foreground call gives the parent the terminal OpenHands answer or an error containing the stop reason and optional safe diagnostic for a non-completed result. That diagnostic names the product, a lifecycle stage, a fixed category, and the observed process outcome, appending safe scaffold error text when the event stream supplied one, without copying raw product output, tool inputs, or environment values. A background call first returns a Job id; the generic job controls later deliver a completion notice, expose the same final answer or failed status detail through `job_output`, and let `job_kill` request cancellation. OpenHands reasoning, tool activity, intermediate messages, stderr, workspace diffs, usage, product ids, and raw protocol payloads are not copied into the parent Session.

#### Token effect

Foreground input grows by the retained final answer or error. Background input also includes the start acknowledgement, completion notice, and any `job_output`, `job_kill`, or later status results; child tokens still do not enter the parent context. This provider adds no parent tool schema by itself.

#### KV Cache effect

Append-only: foreground adds one result after the reusable parent prefix, while background appends the Job acknowledgement, notice, and later control or collection results. Background scheduling can add a notice-driven turn, but none of these messages rewrites the earlier prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define when this provider is a poor fit or needs special operational care. They are current package constraints, not a general OpenHands comparison or a task backlog.

- **One fresh process per run** — there is no continuation, resume, pooling, progress stream, or access to the OpenHands conversation the CLI persists under `~/.openhands/conversations`.
- **Headless auto-approval is a product fact** — OpenHands headless mode always auto-approves the child's actions; the parent's sandbox and approval axes remain the only enforced permission boundary.
- **Task travels as one argument** — the CLI accepts the task only through `--task`, so a delegation above the single-argument ceiling fails loudly instead of degrading.
- **No first-run onboarding** — an unconfigured CLI (missing LLM settings and no supplied key) surfaces as a `product-error` result; complete `openhands` setup or supply `env.LLM_*` explicitly.
- **Static instance selection** — Profile rows fix provider names, commands, optional models, and tool bindings; calls cannot choose or change either a provider or model dynamically, and every exposed tool needs a unique `toolName`.

-----

<a id="dev-note"></a>
### Dev Note

None.
