/**
 * One-shot OpenHands child lifecycle: spawn the official CLI headless child
 * through the subprocess seam with its documented JSONL output mode, publish
 * after the process exists, classify only a terminal `FinishAction` as
 * completion, and dispose to whole-tree quiescence.
 *
 * @module @deepseek-ai/dsh-subagent-openhands/run
 */

import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  settleRunResult,
  subprocessRunHandle,
  type SubagentResult,
  type SubagentRun,
  type SubagentStartRequest,
  type SubagentStopReason,
} from '@deepseek-ai/dsh-subagent'
import type {
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { OpenhandsCliWire } from './wire.ts'

/** Default POSIX grace between subprocess termination tiers. */
export const DEFAULT_DISPOSE_GRACE_MS = 3_000

/** Default executable name resolved from the user's `PATH`. */
export const DEFAULT_OPENHANDS_COMMAND = 'openhands'

/**
 * Ceiling on the UTF-8 size of one delegated task. The CLI accepts the task
 * as one `--task` argument, and the kernel limits a single argument well
 * below the total argv budget (Linux `MAX_ARG_STRLEN` is 128 KiB); fail
 * loudly instead of pushing an `E2BIG` into an ambiguous spawn failure.
 */
export const MAX_TASK_UTF8_BYTES = 100_000

const utf8Encoder = new TextEncoder()

type OpenhandsFailureStage =
  | 'spawn'
  | 'run'
  | 'process'
  | 'teardown'

type OpenhandsFailureCategory =
  | 'process'
  | 'product-error'
  | 'invalid-result'
  | 'unknown'

interface OpenhandsFailureFacts {
  readonly stage: OpenhandsFailureStage
  readonly category: OpenhandsFailureCategory
  readonly outcome?: SubprocessOutcome | undefined
}

/* jscpd:ignore-start -- sibling product providers intentionally keep a
 * parallel safe-failure projection without adding a shared diagnostics owner. */
function failureDiagnostic(facts: OpenhandsFailureFacts): string {
  const fields = [
    'product: OpenHands',
    `stage: ${facts.stage}`,
    `category: ${facts.category}`,
  ]
  const processFields = [
    ['exit code', facts.outcome?.exitCode],
    ['signal', facts.outcome?.signal],
  ] as const
  for (const [label, value] of processFields) {
    if (value !== null && value !== undefined) fields.push(`${label}: ${value}`)
  }
  return `Product subagent failure (${fields.join('; ')})`
}
/* jscpd:ignore-end */

class OpenhandsRunFailure extends Error {
  constructor(
    readonly facts: OpenhandsFailureFacts,
    cause?: unknown,
  ) {
    super(
      `subagent-openhands: ${failureDiagnostic(facts)}`,
      cause === undefined ? undefined : { cause },
    )
    this.name = 'OpenhandsRunFailure'
  }
}

/**
 * Hide an unpublished Host failure behind fixed safe startup facts.
 * @param cause Original Host failure retained for internal diagnostics.
 * @returns A startup failure whose message contains only fixed safe facts.
 */
export function openhandsStartupFailure(cause: unknown): Error {
  return new OpenhandsRunFailure({
    stage: 'spawn',
    category: 'unknown',
  }, cause)
}

/**
 * Build the fixed headless CLI command line for one delegated task.
 * @param command - configured executable (default `openhands`).
 * @param task - the one-shot task text.
 * @param model - optional LiteLLM model slug fixed for this instance.
 * @returns the exact child argv.
 */
export function openhandsCliArgv(
  command: string,
  task: string,
  model?: string,
): string[] {
  return [
    command,
    '--headless',
    '--json',
    '--exit-without-confirmation',
    ...model === undefined ? [] : ['--override-with-envs'],
    '--task',
    task,
  ]
}

/**
 * Compose the explicit child environment overlay.
 * @param model - optional LiteLLM model slug; also switches the CLI onto its
 * documented environment override mode.
 * @param env - deployment/test entries layered last.
 * @returns explicit values for the subprocess seam's env overlay.
 */
export function openhandsChildEnv(
  model: string | undefined,
  env: Record<string, string>,
): Record<string, string> {
  return {
    // Plain-text status output must not precede the JSONL event stream.
    OPENHANDS_SUPPRESS_BANNER: '1',
    ...model === undefined ? {} : { LLM_MODEL: model },
    ...env,
  }
}

/* jscpd:ignore-start -- sibling product providers intentionally keep
 * product-private run inputs and error normalization instead of a shared
 * lifecycle owner. */
/** Fully resolved inputs for one OpenHands CLI run. */
export interface OpenhandsRunSpec {
  /** Parent Session workspace, also the CLI child's working directory. */
  readonly cwd: string
  /** Executable name or path for the official CLI (default `openhands`). */
  readonly command: string
  /** Profile-selected LiteLLM model; omitted to preserve OpenHands settings. */
  readonly model?: string
  /** Explicit deployment/test environment layered after the banner default. */
  readonly env: Record<string, string>
  /** Subprocess termination grace passed to the shared process-tree owner. */
  readonly disposeGraceMs: number
  /** Shared subprocess service spawn operation. */
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  /** Diagnostic sink for a post-publication error flattened into a result. */
  readonly onError?: (error: Error, stopReason: SubagentStopReason) => void
}

function thrown(value: unknown): Error {
  /* v8 ignore next -- typed subprocess failures reject with Error. */
  return value instanceof Error ? value : new Error(String(value))
}
/* jscpd:ignore-end */

/**
 * Validate and preserve the one-shot task before crossing the process boundary.
 * @param prompt - task content accepted from the shared subagent service.
 * @returns the exact non-empty text, as one CLI `--task` argument.
 */
/* jscpd:ignore-start -- sibling product providers intentionally keep parallel
 * task admission instead of adding a shared task-admission owner. */
export function textTask(prompt: readonly ContentBlock[]): string {
  if (prompt.length === 0) {
    throw new Error('subagent-openhands: the one-shot task must contain only text blocks')
  }
  const texts: string[] = []
  for (const block of prompt) {
    if (block.type !== 'text') {
      throw new Error('subagent-openhands: the one-shot task must contain only text blocks')
    }
    texts.push(block.text)
  }
  const task = texts.join('')
  if (task.trim().length === 0) {
    throw new Error('subagent-openhands: the one-shot task must not be empty')
  }
  if (utf8Encoder.encode(task).byteLength > MAX_TASK_UTF8_BYTES) {
    throw new Error(
      `subagent-openhands: the one-shot task exceeds ${MAX_TASK_UTF8_BYTES} UTF-8 bytes — the CLI accepts it as a single --task argument; split the delegation`,
    )
  }
  return task
}
/* jscpd:ignore-end */

/**
 * Detach the wire, terminate the managed process tree, and wait for the
 * subprocess owner to prove it is gone.
 * @param wire - private JSONL event reader.
 * @param child - shared-service handle that owns the process tree.
 */
export async function disposeOpenhandsChild(
  wire: OpenhandsCliWire,
  child: SubprocessHandle,
): Promise<void> {
  wire.stop()

  /* jscpd:ignore-start -- sibling product providers intentionally keep a
   * parallel teardown ladder; process-tree ownership stays with the seam. */
  if (child.pid > 0) {
    let outcome: SubprocessOutcome | undefined
    void child.done.then(
      (value) => { outcome = value },
      /* v8 ignore next -- a positive pid excludes spawn-level done rejection. */
      () => {},
    )
    try {
      child.stdin?.end()
    } catch {
      // A concurrently closed stdin does not change tree ownership below.
    }
    child.terminate()
    try {
      await child.waitForExit()
    } catch (error: unknown) {
      throw new OpenhandsRunFailure({
        stage: 'teardown',
        category: 'unknown',
        outcome,
      }, thrown(error))
    }
    // waitForExit proved the tree is gone; a rejected done at a positive pid
    // is an owner-side failure of an already-terminated process, not a leak.
    await child.done.catch(() => {})
  } else {
    await child.done.catch(() => {})
  }
  /* jscpd:ignore-end */
}

/**
 * Start the real `openhands --headless --json` child and publish its one-shot
 * run.
 * @param request - resolved shared subagent request.
 * @param spec - Workspace, command, environment, process service, and diagnostic policy.
 * @returns the published run after the CLI process exists.
 */
export async function startOpenhandsRun(
  request: SubagentStartRequest,
  spec: OpenhandsRunSpec,
): Promise<SubagentRun> {
  const task = textTask(request.prompt)
  if (request.signal.aborted) {
    throw new Error('subagent-openhands: request was aborted before CLI startup')
  }

  let child: SubprocessHandle
  try {
    child = spec.spawn({
      argv: openhandsCliArgv(spec.command, task, spec.model),
      cwd: spec.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: spec.disposeGraceMs,
      env: openhandsChildEnv(spec.model, spec.env),
    })
  } catch (error: unknown) {
    throw new OpenhandsRunFailure({
      stage: 'spawn',
      category: 'unknown',
    }, thrown(error))
  }

  if (child.pid <= 0) {
    let spawnError: Error = new OpenhandsRunFailure({
      stage: 'spawn',
      category: 'process',
    })
    try {
      await child.done
    } catch (error: unknown) {
      spawnError = openhandsStartupFailure(thrown(error))
    }
    throw spawnError
  }

  const wire = new OpenhandsCliWire(
    child.stdout as NonNullable<SubprocessHandle['stdout']>,
  )
  wire.start()
  /* jscpd:ignore-start -- sibling product providers intentionally keep a
   * parallel stderr observation sink without a shared forwarding owner. */
  const onStderr = (chunk: Buffer | string): void => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    try {
      // Synchronous fd forwarding preserves byte order without owning a
      // backpressure queue. A slow host sink can block this event-loop turn.
      writeFileSync(process.stderr.fd, bytes)
    } catch {
      // Host stderr is an observation sink, not a child-run failure authority.
    }
  }
  const onStderrError = (): void => {
    // Stderr observation is auxiliary. The exit outcome remains the only
    // terminal authority if the diagnostic stream itself fails.
  }
  child.stderr?.on('data', onStderr)
  child.stderr?.on('error', onStderrError)
  /* jscpd:ignore-end */
  const disposeProcess = async (): Promise<void> => {
    try {
      await disposeOpenhandsChild(wire, child)
      // Let stderr already queued by the process close reach the Host before
      // its forwarding listeners are detached.
      await new Promise<void>((resolve) => { setImmediate(resolve) })
    } finally {
      child.stderr?.off('data', onStderr)
      child.stderr?.off('error', onStderrError)
    }
  }

  const runAbort = new AbortController()
  const requestCancel = (): void => {
    if (runAbort.signal.aborted) return
    runAbort.abort(new Error('subagent-openhands: run cancelled locally'))
    // The headless CLI has no interactive interrupt: cancelling the run owns
    // the tree termination the shared subprocess service will complete.
    child.terminate()
  }
  const onAbort = (): void => { requestCancel() }
  request.signal.addEventListener('abort', onAbort, { once: true })

  let diagnostic: string | undefined
  const recordDiagnostic = (
    facts: OpenhandsFailureFacts,
    errorDetail: string | undefined,
  ): string => {
    const failure = failureDiagnostic(facts)
    diagnostic = errorDetail === undefined
      ? failure
      : `${failure}\nOpenHands agent error: ${errorDetail}`
    return diagnostic
  }

  const result: Promise<SubagentResult> = settleRunResult({
    attempt: async () => {
      let outcome: SubprocessOutcome
      try {
        outcome = await child.done
      } catch (error: unknown) {
        const failure = new OpenhandsRunFailure({
          stage: 'process',
          category: 'process',
        }, thrown(error))
        recordDiagnostic(failure.facts, wire.collectFacts().errorDetail)
        throw failure
      }
      if (runAbort.signal.aborted) {
        throw new Error('subagent-openhands: run cancelled locally')
      }
      // Let the final JSONL frames already queued in Node reach the wire
      // before classification reads its facts.
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      const facts = wire.collectFacts()
      const output = wire.collectOutput()
      if (outcome.exitCode === 0 && facts.finished && output.length > 0) {
        return { output, stopReason: 'completed' }
      }
      const category: OpenhandsFailureCategory = outcome.exitCode === 0
        ? 'invalid-result'
        : outcome.exitCode === null
          ? 'process'
          : 'product-error'
      const failure = new OpenhandsRunFailure({ stage: 'run', category, outcome })
      recordDiagnostic(failure.facts, facts.errorDetail)
      throw failure
    },
    /* jscpd:ignore-start -- sibling product providers intentionally compose the
     * shared settlement and publication helpers with parallel wiring. */
    collectOutput: () => wire.collectOutput(),
    collectDiagnostic: () => diagnostic,
    cancelled: () => runAbort.signal.aborted,
    onError: spec.onError,
    signal: request.signal,
    onAbort,
  })
  /* jscpd:ignore-end */

  return subprocessRunHandle({
    id: SessionId(randomUUID()),
    result,
    signal: request.signal,
    onAbort,
    requestCancel,
    teardown: disposeProcess,
  })
  /* jscpd:ignore-end */
}
