import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import * as yaml from 'js-yaml'
import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type {
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as openhands from '../src/index.ts'
import * as invariant from '../src/invariant.ts'
import {
  DEFAULT_DISPOSE_GRACE_MS,
  MAX_TASK_UTF8_BYTES,
  disposeOpenhandsChild,
  openhandsChildEnv,
  openhandsCliArgv,
  startOpenhandsRun,
  textTask,
  type OpenhandsRunSpec,
} from '../src/run.ts'
import { OpenhandsCliWire } from '../src/wire.ts'

const { hostStderrWrite } = vi.hoisted(() => ({
  hostStderrWrite: {
    capture: false,
    failNext: false,
    chunks: [] as Buffer[],
  },
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    writeFileSync(
      fd: number,
      value: string | Uint8Array,
    ): void {
      if (fd === 2 && hostStderrWrite.capture) {
        if (hostStderrWrite.failNext) {
          hostStderrWrite.failNext = false
          throw Object.assign(new Error('host stderr broke'), { code: 'EIO' })
        }
        const bytes = typeof value === 'string'
          ? Buffer.from(value)
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        hostStderrWrite.chunks.push(bytes)
        return
      }
      actual.writeFileSync(fd, value)
    },
  }
})

type JsonObject = Record<string, unknown>

const fakeParent = {
  id: 'parent',
  session: { header: { cwd: process.cwd() } },
} as unknown as Agent

function request(
  prompt: ContentBlock[] = [{ type: 'text', text: 'do the task' }],
  signal = new AbortController().signal,
) {
  return { prompt, parent: fakeParent, signal }
}

interface FakeChildOptions {
  readonly pid?: number
  readonly doneError?: Error
  readonly waitForExitError?: Error
}

interface FakeChild {
  readonly handle: SubprocessHandle
  readonly fromChild: PassThrough
  readonly stderr: PassThrough
  readonly settle: (outcome?: SubprocessOutcome) => void
  readonly fail: (error: Error) => void
  readonly sendJsonl: (events: readonly JsonObject[], statusLines?: readonly string[]) => void
  readonly terminate: ReturnType<typeof vi.fn>
  readonly waitForExit: ReturnType<typeof vi.fn>
}

function fakeChild(options: FakeChildOptions = {}): FakeChild {
  const fromChild = new PassThrough()
  const stderr = new PassThrough()
  let exited = false
  let resolveDone!: (outcome: SubprocessOutcome) => void
  let rejectDone!: (error: Error) => void
  const done = new Promise<SubprocessOutcome>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  const settle = (
    outcome: SubprocessOutcome = { exitCode: 0, signal: null },
  ): void => {
    if (exited) return
    exited = true
    resolveDone(outcome)
  }
  const fail = (error: Error): void => {
    if (exited) return
    exited = true
    rejectDone(error)
  }
  if (options.doneError !== undefined) fail(options.doneError)
  const terminate = vi.fn(() => settle())
  const waitForExit = vi.fn(async (_signal?: AbortSignal) => {
    if (options.waitForExitError !== undefined) {
      throw options.waitForExitError
    }
    await done.catch(() => {})
    return true
  })
  const handle: SubprocessHandle = {
    pid: options.pid ?? 1234,
    stdin: new PassThrough(),
    stdout: fromChild,
    stderr,
    collected: {},
    done,
    terminate,
    waitForExit,
  }
  return {
    handle,
    fromChild,
    stderr,
    settle,
    fail,
    sendJsonl: (events, statusLines = []) => {
      const lines = [
        ...statusLines,
        ...events.map(event => JSON.stringify(event)),
      ]
      fromChild.write(`${lines.join('\n')}\n`)
    },
    terminate,
    waitForExit,
  }
}

function runSpec(
  child: FakeChild,
  overrides: Partial<OpenhandsRunSpec> = {},
): OpenhandsRunSpec {
  return {
    cwd: process.cwd(),
    command: 'openhands',
    env: {},
    disposeGraceMs: DEFAULT_DISPOSE_GRACE_MS,
    spawn: () => child.handle,
    ...overrides,
  }
}

function agentMessage(text: string): JsonObject {
  return {
    id: 'event-agent',
    timestamp: '2026-08-30T00:00:00',
    kind: 'MessageEvent',
    source: 'agent',
    llm_message: { role: 'assistant', content: [{ type: 'text', text }] },
  }
}

function finishAction(message?: string): JsonObject {
  return {
    id: 'event-finish',
    timestamp: '2026-08-30T00:00:01',
    kind: 'ActionEvent',
    source: 'agent',
    tool_name: 'finish',
    thought: [],
    action: { kind: 'FinishAction', ...(message === undefined ? {} : { message }) },
  }
}

function agentError(error: string): JsonObject {
  return {
    id: 'event-error',
    timestamp: '2026-08-30T00:00:02',
    kind: 'AgentErrorEvent',
    source: 'agent',
    tool_name: 'finish',
    error,
  }
}

function expectedFailureDiagnostic(
  stage: string,
  category: string,
  options: {
    readonly exitCode?: number
    readonly signal?: string
  } = {},
): string {
  const fields = [
    'product: OpenHands',
    `stage: ${stage}`,
    `category: ${category}`,
  ]
  if (options.exitCode !== undefined) fields.push(`exit code: ${options.exitCode}`)
  if (options.signal !== undefined) fields.push(`signal: ${options.signal}`)
  return `Product subagent failure (${fields.join('; ')})`
}

describe('task admission and package contracts', () => {
  it('ships one independently installable provider-only Bundle patch', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      files?: string[]
      dsh?: { bundle?: { patch?: string } }
    }
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(manifest.files).toContain('cordis.patch.yml')
    expect(manifest.dependencies).not.toHaveProperty('@deepseek-ai/dsh-subagent-codex')
    expect(manifest.dependencies).not.toHaveProperty('openhands')

    const parsed = yaml.load(readFileSync(resolve(root, manifest.dsh!.bundle!.patch!), 'utf8'))
    const rows = Array.isArray(parsed)
      ? (parsed as Array<{ insert?: Array<{ id?: string; name?: string }> }>).flatMap(entry => entry.insert ?? [])
      : []
    expect(rows).toEqual([{
      id: 'subagent-openhands',
      name: '@deepseek-ai/dsh-subagent-openhands',
    }])
    expect(JSON.stringify(rows)).not.toContain('tool-subagent')
  })

  it('accepts one or more text blocks and rejects empty, non-text, or oversized tasks', () => {
    expect(textTask([{ type: 'text', text: 'one' }])).toBe('one')
    expect(textTask([
      { type: 'text', text: 'one ' },
      { type: 'text', text: 'two' },
    ])).toBe('one two')
    expect(() => textTask([])).toThrow('must contain only text blocks')
    expect(() => textTask([{ type: 'image', data: 'x' } as unknown as ContentBlock]))
      .toThrow('must contain only text blocks')
    expect(() => textTask([{ type: 'text', text: '  \n ' }])).toThrow('must not be empty')
    expect(() => textTask([{ type: 'text', text: 'x'.repeat(MAX_TASK_UTF8_BYTES + 1) }]))
      .toThrow(`exceeds ${MAX_TASK_UTF8_BYTES} UTF-8 bytes`)
  })

  it('builds the fixed headless argv and environment overlay', () => {
    expect(openhandsCliArgv('openhands', 'fix the bug')).toEqual([
      'openhands',
      '--headless',
      '--json',
      '--exit-without-confirmation',
      '--task',
      'fix the bug',
    ])
    expect(openhandsCliArgv('uvx-openhands', 'fix the bug', 'deepseek/deepseek-chat')).toEqual([
      'uvx-openhands',
      '--headless',
      '--json',
      '--exit-without-confirmation',
      '--override-with-envs',
      '--task',
      'fix the bug',
    ])
    expect(openhandsChildEnv(undefined, {})).toEqual({ OPENHANDS_SUPPRESS_BANNER: '1' })
    expect(openhandsChildEnv('deepseek/deepseek-chat', { LLM_API_KEY: 'sk-test' })).toEqual({
      OPENHANDS_SUPPRESS_BANNER: '1',
      LLM_MODEL: 'deepseek/deepseek-chat',
      LLM_API_KEY: 'sk-test',
    })
  })

  it('registers the default descriptor, validates config, and unregisters on HMR', async () => {
    const ctx = new Context()
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    const fiber = await ctx.plugin(openhands, {})
    const provider = ctx.subagents.getProvider('openhands')!
    expect(provider).toMatchObject({
      name: 'openhands',
      capabilities: {
        agentOptions: false,
        outputSchema: false,
        depthLimit: false,
        toolFilter: false,
        persona: false,
      },
      inheritsParentContext: false,
    })
    expect(ctx.subagents.list()).toEqual(['openhands'])
    await fiber.dispose()
    expect(ctx.subagents.list()).toEqual([])

    for (const disposeGraceMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(ctx.plugin(openhands, { disposeGraceMs }))
        .rejects.toThrow('disposeGraceMs must be a positive finite number')
    }
    await expect(ctx.plugin(openhands, { disposeGraceMs: MAX_TIMER_DELAY_MS + 1 }))
      .rejects.toThrow(`disposeGraceMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
    await ctx.fiber.dispose()
  })

  it('keeps the namespace export shape and package-owned empty invariant', async () => {
    expect('default' in openhands).toBe(false)
    expect(openhands.name).toBe('subagent-openhands')
    expect(openhands.inject).toEqual(['subagents', 'subprocess'])
    const loader = Object.create(Loader.prototype) as Loader
    expect(loader.unwrapExports(openhands)).toBe(openhands)

    const dispose = vi.fn()
    const register = vi.fn((
      _packageName: string,
      _installer: InvariantInstaller,
    ) => dispose)
    const ctx = { invariants: { register } } as unknown as Context
    await expect(invariant.apply(ctx)).resolves.toBe(dispose)
    expect(register).toHaveBeenCalledWith(
      '@deepseek-ai/dsh-subagent-openhands',
      expect.any(Function),
    )
    const install = register.mock.calls[0]![1]
    await install(new Context(), (message) => { throw new Error(message) })
    expect(invariant.name).toBe('subagent-openhands-invariant')
    expect(invariant.inject).toEqual(['invariants'])
  })
})

describe('OpenhandsCliWire', () => {
  function wire(child: FakeChild): OpenhandsCliWire {
    const value = new OpenhandsCliWire(child.handle.stdout!)
    value.start()
    return value
  }

  async function facts(child: FakeChild): Promise<ReturnType<OpenhandsCliWire['collectFacts']>> {
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    const value = new OpenhandsCliWire(child.handle.stdout!)
    return value.collectFacts()
  }

  it('keeps the last agent answer, the terminal finish, and scaffold errors', async () => {
    const child = fakeChild()
    const value = wire(child)
    child.sendJsonl([
      {
        kind: 'MessageEvent',
        source: 'user',
        llm_message: { role: 'user', content: [{ type: 'text', text: 'do the task' }] },
      },
      { kind: 'ObservationEvent', source: 'environment', observation: { is_error: true } },
      agentMessage('first answer'),
      agentMessage('  '),
      agentMessage('final answer'),
      agentError('boom'),
    ], ['Agent is working', 'Conversation ID: abc123'])
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(value.collectFacts()).toEqual({
      lastAgentText: 'final answer',
      finished: false,
      finishMessage: undefined,
      errorDetail: 'boom',
    })
    expect(value.collectOutput()).toEqual([{ type: 'text', text: 'final answer' }])
    value.stop()
  })

  it('prefers the FinishAction message over earlier agent messages', async () => {
    const child = fakeChild()
    const value = wire(child)
    child.sendJsonl([
      agentMessage('intermediate'),
      finishAction('the real answer'),
    ])
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(value.collectFacts()).toEqual({
      lastAgentText: 'intermediate',
      finished: true,
      finishMessage: 'the real answer',
      errorDetail: undefined,
    })
    expect(value.collectOutput()).toEqual([{ type: 'text', text: 'the real answer' }])
    value.stop()
  })

  it('accepts string message content and skips non-text blocks', async () => {
    const child = fakeChild()
    const value = wire(child)
    child.sendJsonl([
      {
        kind: 'MessageEvent',
        source: 'agent',
        llm_message: { role: 'assistant', content: 'plain string answer' },
      },
    ])
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(value.collectOutput()).toEqual([{ type: 'text', text: 'plain string answer' }])

    const imageChild = fakeChild()
    const imageWire = wire(imageChild)
    imageChild.sendJsonl([{
      kind: 'MessageEvent',
      source: 'agent',
      llm_message: {
        role: 'assistant',
        content: [{ type: 'image', image_urls: [] }, { type: 'text', text: '  ' }],
      },
    }])
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(imageWire.collectOutput()).toEqual([])
    imageWire.stop()
    value.stop()
  })

  it('ignores malformed lines, non-object lines, and unknown event kinds', async () => {
    const child = fakeChild()
    const value = wire(child)
    child.fromChild.write([
      'not json {',
      '"just a string"',
      JSON.stringify({ kind: 'ConversationStateUpdateEvent', source: 'environment' }),
      JSON.stringify({ kind: 'MessageEvent', source: 'agent' }),
      JSON.stringify({ kind: 'ActionEvent', action: { kind: 'TerminalAction' } }),
    ].join('\n') + '\n')
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(value.collectFacts()).toEqual({
      lastAgentText: undefined,
      finished: false,
      finishMessage: undefined,
      errorDetail: undefined,
    })
    value.stop()
  })

  it('collects nothing before any event arrives', async () => {
    const child = fakeChild()
    expect(await facts(child)).toEqual({
      lastAgentText: undefined,
      finished: false,
      finishMessage: undefined,
      errorDetail: undefined,
    })
  })

  it('narrows malformed event fields without retaining facts', async () => {
    const child = fakeChild()
    const value = wire(child)
    child.fromChild.emit('data', [
      JSON.stringify({ kind: 'MessageEvent', source: 'agent', llm_message: 7 }),
      '',
      JSON.stringify({ kind: 'MessageEvent', source: 'agent', llm_message: { content: 42 } }),
      JSON.stringify({
        kind: 'MessageEvent',
        source: 'agent',
        llm_message: { content: [null, 'loose', { type: 'text', text: 'kept' }] },
      }),
      JSON.stringify({ kind: 'ActionEvent', action: null }),
      JSON.stringify({ kind: 'ActionEvent', action: { kind: 'FinishAction', message: 5 } }),
      JSON.stringify({ kind: 'AgentErrorEvent', error: '  ' }),
    ].join('\n') + '\n')
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(value.collectFacts()).toEqual({
      lastAgentText: 'kept',
      finished: true,
      finishMessage: undefined,
      errorDetail: undefined,
    })
    value.stop()
  })
})

describe('run lifecycle and quiescence', () => {
  it('spawns the fixed headless CLI in the parent workspace and completes on FinishAction', async () => {
    const child = fakeChild()
    const spawnSpecs: SubprocessSpawnSpec[] = []
    const run = await startOpenhandsRun(request(), runSpec(child, {
      spawn: (spec) => {
        spawnSpecs.push(spec)
        return child.handle
      },
    }))
    expect(spawnSpecs).toEqual([{
      argv: [
        'openhands',
        '--headless',
        '--json',
        '--exit-without-confirmation',
        '--task',
        'do the task',
      ],
      cwd: process.cwd(),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: DEFAULT_DISPOSE_GRACE_MS,
      env: { OPENHANDS_SUPPRESS_BANNER: '1' },
    }])
    child.sendJsonl([
      agentMessage('working'),
      finishAction('the answer'),
    ], ['Agent is working'])
    child.settle({ exitCode: 0, signal: null })
    await expect(run.result).resolves.toEqual({
      output: [{ type: 'text', text: 'the answer' }],
      stopReason: 'completed',
    })
    expect(child.terminate).not.toHaveBeenCalled()
    await run.dispose()
    // Local cancellation plus the teardown ladder each ask the shared owner
    // to terminate; the owner collapses the second request.
    expect(child.terminate).toHaveBeenCalledTimes(2)
  })

  it('falls back to the last agent message when FinishAction omits one', async () => {
    const child = fakeChild()
    const run = await startOpenhandsRun(request(), runSpec(child))
    child.sendJsonl([agentMessage('last word'), finishAction()])
    child.settle({ exitCode: 0, signal: null })
    await expect(run.result).resolves.toEqual({
      output: [{ type: 'text', text: 'last word' }],
      stopReason: 'completed',
    })
    await run.dispose()
  })

  it('applies the configured model through the environment override mode', async () => {
    const child = fakeChild()
    const spawnSpecs: SubprocessSpawnSpec[] = []
    const run = await startOpenhandsRun(request(), runSpec(child, {
      model: 'deepseek/deepseek-chat',
      env: { LLM_API_KEY: 'sk-test' },
      spawn: (spec) => {
        spawnSpecs.push(spec)
        return child.handle
      },
    }))
    expect(spawnSpecs[0]!.argv).toContain('--override-with-envs')
    expect(spawnSpecs[0]!.env).toEqual({
      OPENHANDS_SUPPRESS_BANNER: '1',
      LLM_MODEL: 'deepseek/deepseek-chat',
      LLM_API_KEY: 'sk-test',
    })
    child.sendJsonl([finishAction('done')])
    child.settle({ exitCode: 0, signal: null })
    await expect(run.result).resolves.toMatchObject({ stopReason: 'completed' })
    await run.dispose()
  })

  it('fails closed on a clean exit without a terminal finish or answer', async () => {
    const child = fakeChild()
    const run = await startOpenhandsRun(request(), runSpec(child))
    child.sendJsonl([agentMessage('partial answer')])
    child.settle({ exitCode: 0, signal: null })
    await expect(run.result).resolves.toEqual({
      output: [{ type: 'text', text: 'partial answer' }],
      diagnostic: expectedFailureDiagnostic('run', 'invalid-result', { exitCode: 0 }),
      stopReason: 'error',
    })
    await run.dispose()
  })

  it('maps a non-zero exit onto product-error with safe scaffold detail', async () => {
    const child = fakeChild()
    const run = await startOpenhandsRun(request(), runSpec(child))
    child.sendJsonl([agentMessage('partial'), agentError('LLM rate limited')])
    child.settle({ exitCode: 2, signal: null })
    await expect(run.result).resolves.toEqual({
      output: [{ type: 'text', text: 'partial' }],
      diagnostic: `${expectedFailureDiagnostic('run', 'product-error', { exitCode: 2 })}\nOpenHands agent error: LLM rate limited`,
      stopReason: 'error',
    })
    await run.dispose()
  })

  it('maps a signal exit without local cancellation onto a process failure', async () => {
    const child = fakeChild()
    const run = await startOpenhandsRun(request(), runSpec(child))
    child.settle({ exitCode: null, signal: 'SIGKILL' })
    await expect(run.result).resolves.toEqual({
      output: [],
      diagnostic: expectedFailureDiagnostic('run', 'process', { signal: 'SIGKILL' }),
      stopReason: 'error',
    })
    await run.dispose()
  })

  it('flattens a child done rejection into a process failure', async () => {
    const child = fakeChild()
    const run = await startOpenhandsRun(request(), runSpec(child))
    child.fail(new Error('spawn thread broke'))
    await expect(run.result).resolves.toEqual({
      output: [],
      diagnostic: expectedFailureDiagnostic('process', 'process'),
      stopReason: 'error',
    })
    await run.dispose()
  })

  it('settles local cancellation immediately and terminates the tree', async () => {
    const child = fakeChild()
    const controller = new AbortController()
    const run = await startOpenhandsRun(request(undefined, controller.signal), runSpec(child))
    controller.abort()
    expect(child.terminate).toHaveBeenCalledTimes(1)
    child.settle({ exitCode: null, signal: 'SIGTERM' })
    await expect(run.result).resolves.toMatchObject({ stopReason: 'aborted' })
    await run.dispose()
    expect(child.terminate).toHaveBeenCalledTimes(2)
  })

  it('rejects before spawn when pre-aborted and contains spawn failures', async () => {
    await expect(startOpenhandsRun(
      request(undefined, AbortSignal.abort(new Error('gone'))),
      runSpec(fakeChild()),
    )).rejects.toThrow('aborted before CLI startup')

    const throwing = fakeChild()
    await expect(startOpenhandsRun(request(), runSpec(throwing, {
      spawn: () => {
        throw new Error('EACCES')
      },
    }))).rejects.toThrow(expectedFailureDiagnostic('spawn', 'unknown'))

    const spawnLevel = fakeChild({ pid: 0, doneError: new Error('ENOENT') })
    await expect(startOpenhandsRun(request(), runSpec(spawnLevel)))
      .rejects.toThrow(expectedFailureDiagnostic('spawn', 'unknown'))
  })

  it('forwards stderr without classifying it and contains host write failures', async () => {
    const child = fakeChild()
    const run = await startOpenhandsRun(request(), runSpec(child))
    hostStderrWrite.capture = true
    hostStderrWrite.chunks.length = 0
    child.stderr.write('openhands: tracing enabled\n')
    child.stderr.emit('data', 'string chunk\n')
    child.stderr.emit('error', new Error('stderr stream broke'))
    hostStderrWrite.failNext = true
    child.stderr.write('second line\n')
    child.sendJsonl([finishAction('done')])
    child.settle({ exitCode: 0, signal: null })
    await expect(run.result).resolves.toMatchObject({ stopReason: 'completed' })
    await run.dispose()
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    // The write failure drops only its own chunk; settlement is unchanged.
    expect(hostStderrWrite.chunks.map(chunk => chunk.toString()))
      .toEqual(['openhands: tracing enabled\n', 'string chunk\n'])
    hostStderrWrite.capture = false
  })

  it('resolves the safe defaults when apply is called directly', async () => {
    const ctx = new Context()
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    const child = fakeChild()
    vi.spyOn(ctx.subprocess, 'spawn').mockReturnValue(child.handle)
    openhands.apply(ctx, { env: {}, disposeGraceMs: 3_000 })
    expect(ctx.subagents.getProvider('openhands')).toBeDefined()
    const spawnSpecs: SubprocessSpawnSpec[] = []
    vi.spyOn(ctx.subprocess, 'spawn').mockImplementation((spec) => {
      spawnSpecs.push(spec)
      return child.handle
    })
    const run = await ctx.subagents.start('openhands', request())
    expect(spawnSpecs[0]!.argv[0]).toBe('openhands')
    expect(spawnSpecs[0]!.env).toEqual({ OPENHANDS_SUPPRESS_BANNER: '1' })
    child.sendJsonl([agentMessage('native settings answer'), finishAction()])
    child.settle({ exitCode: 0, signal: null })
    await expect(run.result).resolves.toEqual({
      output: [{ type: 'text', text: 'native settings answer' }],
      stopReason: 'completed',
    })
    await run.dispose()
    await ctx.fiber.dispose()
  })

  it('wraps an unusable parent workspace behind fixed startup facts', async () => {
    const ctx = new Context()
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(openhands, {})
    const warnings: unknown[] = []
    ctx.logger.warn = (format: string, ...args: unknown[]) => {
      warnings.push(args.length > 0 ? args[0] : format)
    }
    const farParent = {
      id: 'parent',
      session: { header: { cwd: resolve(process.cwd(), 'no', 'such', 'dir') } },
    } as unknown as Agent
    await expect(ctx.subagents.start('openhands', {
      prompt: [{ type: 'text', text: 'task' }],
      parent: farParent,
      signal: new AbortController().signal,
    })).rejects.toThrow(expectedFailureDiagnostic('spawn', 'unknown'))
    expect(warnings).toHaveLength(1)

    await expect(ctx.subagents.start('openhands', {
      prompt: [{ type: 'text', text: 'task' }],
      parent: farParent,
      signal: AbortSignal.abort(new Error('gone')),
    })).rejects.toThrow('aborted before CLI startup')
    await ctx.fiber.dispose()
  })

  it('keeps overlapping runs isolated', async () => {
    const first = fakeChild()
    const second = fakeChild()
    const firstRun = await startOpenhandsRun(request(), runSpec(first))
    const secondRun = await startOpenhandsRun(request(), runSpec(second))
    first.sendJsonl([finishAction('first answer')])
    second.sendJsonl([agentError('second failed')])
    first.settle({ exitCode: 0, signal: null })
    second.settle({ exitCode: 3, signal: null })
    await expect(firstRun.result).resolves.toMatchObject({
      output: [{ type: 'text', text: 'first answer' }],
      stopReason: 'completed',
    })
    await expect(secondRun.result).resolves.toMatchObject({ stopReason: 'error' })
    await firstRun.dispose()
    await secondRun.dispose()
  })

  it('uses the registered provider config and logs flattened errors', async () => {
    const ctx = new Context()
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    const child = fakeChild()
    const spawnSpecs: SubprocessSpawnSpec[] = []
    vi.spyOn(ctx.subprocess, 'spawn').mockImplementation((spec) => {
      spawnSpecs.push(spec)
      return child.handle
    })
    const warnings: string[] = []
    ctx.logger.warn = (format: string, ...args: unknown[]) => {
      warnings.push(args.length > 0 ? String(args[0]) : format)
    }
    await ctx.plugin(openhands, {
      providerName: 'openhands-named',
      command: 'openhands-custom',
      model: 'openrouter/anthropic/claude-sonnet-4.5',
      env: { LLM_API_KEY: 'sk-test' },
      disposeGraceMs: 17,
    })
    const run = await ctx.subagents.start('openhands-named', request())
    expect(spawnSpecs[0]!.argv[0]).toBe('openhands-custom')
    expect(spawnSpecs[0]!.argv).toContain('--override-with-envs')
    expect(spawnSpecs[0]!.env).toEqual({
      OPENHANDS_SUPPRESS_BANNER: '1',
      LLM_MODEL: 'openrouter/anthropic/claude-sonnet-4.5',
      LLM_API_KEY: 'sk-test',
    })
    expect(spawnSpecs[0]!.graceMs).toBe(17)
    child.settle({ exitCode: 7, signal: null })
    await expect(run.result).resolves.toMatchObject({ stopReason: 'error' })
    await run.dispose()
    expect(warnings.filter(message => message.includes('Product subagent failure')).length).toBe(1)
    await ctx.fiber.dispose()
  })

  it('requires a parent session cwd', async () => {
    const ctx = new Context()
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(openhands, {})
    const cwdless = {
      id: 'parent',
      session: { header: {} },
    } as unknown as Agent
    await expect(ctx.subagents.start('openhands', {
      prompt: [{ type: 'text', text: 'task' }],
      parent: cwdless,
      signal: new AbortController().signal,
    })).rejects.toThrow('no working directory for the child')
    await ctx.fiber.dispose()
  })
})

describe('disposeOpenhandsChild', () => {
  it('closes stdin, terminates, and waits for the managed tree', async () => {
    const child = fakeChild()
    const wire = new OpenhandsCliWire(child.handle.stdout!)
    wire.start()
    await expect(disposeOpenhandsChild(wire, child.handle)).resolves.toBeUndefined()
    expect(child.terminate).toHaveBeenCalledTimes(1)
    expect(child.waitForExit).toHaveBeenCalledTimes(1)
  })

  it('contains a concurrently closed stdin error', async () => {
    const child = fakeChild()
    const wire = new OpenhandsCliWire(child.handle.stdout!)
    const stdin = child.handle.stdin as PassThrough
    stdin.end()
    vi.spyOn(stdin, 'end').mockImplementation(() => {
      throw new Error('already closed')
    })
    await expect(disposeOpenhandsChild(wire, child.handle)).resolves.toBeUndefined()
  })

  it('handles a spawn-level failure with no process tree', async () => {
    const child = fakeChild({ pid: 0, doneError: new Error('ENOENT') })
    const wire = new OpenhandsCliWire(child.handle.stdout!)
    await expect(disposeOpenhandsChild(wire, child.handle)).resolves.toBeUndefined()
    expect(child.terminate).not.toHaveBeenCalled()
  })

  it('reports tree-wait failure with safe teardown facts', async () => {
    const child = fakeChild({ waitForExitError: new Error('wait broke') })
    const wire = new OpenhandsCliWire(child.handle.stdout!)
    await expect(disposeOpenhandsChild(wire, child.handle))
      .rejects.toThrow(expectedFailureDiagnostic('teardown', 'unknown', { exitCode: 0 }))
  })
})
