/**
 * Profile-named OpenHands one-shot subagent provider. Every accepted run
 * starts a fresh official OpenHands CLI child in its documented headless
 * JSONL mode inside the delegating Session's workspace and publishes after
 * the process exists.
 *
 * @module @deepseek-ai/dsh-subagent-openhands
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import {
  assertPositiveFinite,
  NO_START_CAPABILITIES,
  resolveChildCwd,
  type ResolvedSubagentStartRequest,
  type SubagentCapabilities,
  type SubagentProvider,
} from '@deepseek-ai/dsh-subagent'
import {
  DEFAULT_DISPOSE_GRACE_MS,
  DEFAULT_OPENHANDS_COMMAND,
  openhandsStartupFailure,
  startOpenhandsRun,
  type OpenhandsRunSpec,
} from './run.ts'

export const name = 'subagent-openhands'
export const inject = ['subagents', 'subprocess']

const DEFAULT_PROVIDER_NAME = 'openhands'

/* jscpd:ignore-start -- sibling product providers intentionally expose
 * overlapping deployment-owned fields without adding a shared config owner. */
/** Deployment-owned command, model, environment, and process-release settings. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `openhands`). */
  providerName?: string
  /**
   * Executable for the official OpenHands CLI, resolved against the child
   * environment's `PATH` (default `openhands`).
   */
  command?: string
  /**
   * LiteLLM model slug fixed for this instance, applied through the CLI's
   * documented environment override mode; omitted to preserve the OpenHands
   * settings file.
   */
  model?: string
  /**
   * Explicit environment entries layered over the subprocess seam's
   * credential-scrubbed parent environment — including the child's own
   * `LLM_API_KEY` and `LLM_BASE_URL` when `model` overrides stored settings.
   */
  env?: Record<string, string>
  /** Grace in milliseconds for CLI process-tree termination. */
  disposeGraceMs?: number
}

export const Config: z<Config> = z.object({
  providerName: z.string().min(1).default(DEFAULT_PROVIDER_NAME),
  command: z.string().min(1).default(DEFAULT_OPENHANDS_COMMAND),
  model: z.string().min(1),
  env: z.dict(z.string()).default({}),
  disposeGraceMs: z.number().default(DEFAULT_DISPOSE_GRACE_MS),
})

type ResolvedConfig = Omit<Required<Config>, 'model'> & Pick<Config, 'model'>
/* jscpd:ignore-end */

/* jscpd:ignore-start -- Cordis registration and shared-seam plumbing mirror
 * the Codex and Claude Code siblings; each product's lifecycle remains
 * package-private. */
class OpenhandsProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = NO_START_CAPABILITIES
  readonly inheritsParentContext = false

  constructor(
    readonly name: string,
    private readonly ctx: Context,
    private readonly config: ResolvedConfig,
  ) {}

  start(request: ResolvedSubagentStartRequest) {
    const parentCwd = request.parent.session.header.cwd
    if (parentCwd === undefined) {
      throw new Error(
        'subagent-openhands: no working directory for the child — delegate from a parent session that has one',
      )
    }
    let cwd: string
    try {
      cwd = resolveChildCwd(
        'subagent-openhands',
        undefined,
        parentCwd,
      )
    } catch (error: unknown) {
      if (request.signal.aborted) {
        throw new Error(
          'subagent-openhands: request was aborted before CLI startup',
        )
      }
      const failure = openhandsStartupFailure(error)
      this.ctx.logger.warn(
        `subagent-openhands "${this.name}": child start failed: %o`,
        failure,
      )
      throw failure
    }
    const spec: OpenhandsRunSpec = {
      cwd,
      command: this.config.command,
      ...this.config.model === undefined ? {} : { model: this.config.model },
      env: this.config.env,
      disposeGraceMs: this.config.disposeGraceMs,
      spawn: spawnSpec => this.ctx.subprocess.spawn(spawnSpec),
      onError: (error, stopReason) => {
        this.ctx.logger.warn(
          `subagent-openhands "${this.name}": child run failed (${stopReason}): ${error.message}`,
        )
      },
    }
    return startOpenhandsRun(request, spec)
  }
}

/**
 * Register one Profile-named OpenHands provider.
 * @param ctx - context carrying shared subagent and subprocess services.
 * @param config - registry name, CLI command, optional model, child environment, and disposal grace.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved: ResolvedConfig = {
    providerName: config.providerName ?? DEFAULT_PROVIDER_NAME,
    command: config.command ?? DEFAULT_OPENHANDS_COMMAND,
    ...config.model === undefined ? {} : { model: config.model },
    env: config.env as Record<string, string>,
    disposeGraceMs: config.disposeGraceMs as number,
  }
  assertPositiveFinite(
    'subagent-openhands',
    'disposeGraceMs',
    resolved.disposeGraceMs,
  )
  if (resolved.disposeGraceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `subagent-openhands: disposeGraceMs must be no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  ctx.subagents.registerProvider(new OpenhandsProvider(
    resolved.providerName,
    ctx,
    resolved,
  ))
}
/* jscpd:ignore-end */
