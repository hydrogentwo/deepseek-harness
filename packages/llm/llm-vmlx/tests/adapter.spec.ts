import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmError,
  ProviderRequestId,
  ReasoningEffortId,
  ToolCallId,
  createMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import * as LlmVmlx from '@deepseek-ai/dsh-llm-vmlx'
import { resolveAdapterOptions } from '@deepseek-ai/dsh-llm-vmlx'
import { httpErrorCode } from '../src/adapter.ts'
import type { Message } from '@deepseek-ai/dsh-llm'
import { assemble } from './assemble.ts'

/** The branded image reference type of an image content block. */
type ImageRef = Extract<Message['content'][number], { type: 'image' }>['attachment']
import { closeMockServers, mockServer, textEvents, thinkingEvents, toolCallEvents } from './mock-server.ts'

let testHome: string

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'dsh-llm-vmlx-'))
  vi.stubEnv('DSH_HOME', testHome)
})

afterEach(async () => {
  await closeMockServers()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  rmSync(testHome, { recursive: true, force: true })
})

async function harness(baseURL: string, config: object = {}) {
  // Configuration carries only the reference; the key comes from the
  // environment, which is the whole credential plane without a mounted seam.
  vi.stubEnv('VMLX_API_KEY', 'test-key')
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmVmlx, { baseURL, ...config })
  return ctx
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream) { /* drain */ }
}

function user(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'plugin', plugin: 'test' },
  })
}

/** The finish failure of one stream, asserting it ended with an error/aborted finish. */
async function failureOf(ctx: Context, options: Parameters<typeof assemble>[1]): Promise<{ kind: string; code?: string; message?: string }> {
  const result = await assemble(ctx, options)
  if (result.finish.kind !== 'error' && result.finish.kind !== 'aborted') {
    throw new Error(`expected an error finish, got ${result.finish.kind}`)
  }
  return { kind: result.finish.kind, code: result.finish.failure.code, message: result.finish.failure.message }
}

describe('httpErrorCode', () => {
  it.each([
    [401, 'AUTH'],
    [403, 'AUTH'],
    [413, 'INVALID_REQUEST'],
    [429, 'RATE_LIMIT'],
    [500, 'SERVER'],
    [503, 'SERVER'],
    [404, 'HTTP_404'],
  ])('maps status %s to %s', (status, code) => {
    expect(httpErrorCode(status)).toBe(code)
  })

  it('maps context-window wording on 400 to CONTEXT_WINDOW_EXCEEDED', () => {
    expect(httpErrorCode(400, { message: 'This model maximum context length is 8192 tokens' }))
      .toBe(CONTEXT_WINDOW_EXCEEDED_CODE)
  })

  it('maps quota wording to QUOTA ahead of the status default', () => {
    expect(httpErrorCode(402, { message: 'insufficient_quota' })).toBe('QUOTA')
    expect(httpErrorCode(400, { message: 'you have exceeded your current quota' })).toBe('QUOTA')
  })

  it('falls back to INVALID_REQUEST for an unmatching 400', () => {
    expect(httpErrorCode(400, { message: 'bad request' })).toBe('INVALID_REQUEST')
  })
})

describe('request serialization on the wire', () => {
  it('sends a text request with system prompt, tools, sampling, and usage reporting', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url)
    await assemble(ctx, {
      model: 'local',
      system: 'Be brief.',
      messages: [user('Hello')],
      tools: [{ name: 'get_weather', description: 'Current weather', parameters: { type: 'object' } }],
      temperature: 0.7,
      maxTokens: 512,
      stop: ['\n\n'],
    })
    expect(server.requests).toHaveLength(1)
    const request = server.requests[0] as Record<string, unknown>
    expect(request.model).toBe('local')
    expect(request.stream).toBe(true)
    expect(request.stream_options).toEqual({ include_usage: true })
    expect(request.max_tokens).toBe(512)
    expect(request.temperature).toBe(0.7)
    expect(request.stop).toEqual(['\n\n'])
    expect(request.messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Hello' },
    ])
    expect(request.tools).toEqual([{
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Current weather',
        parameters: { type: 'object' },
      },
    }])
    // An unauthenticated server gets no Authorization header, and every
    // provider request carries the mandatory User-Agent attribution.
    expect(server.headers[0]?.authorization).toBeUndefined()
    expect(String(server.headers[0]?.['user-agent'])).toContain('deepseek-harness/')
  })

  it('sends the bearer token when a credential is configured', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url, { apiKeyEnv: 'VMLX_API_KEY' })
    await drain(ctx.llm.stream({
      provider: 'vmlx',
      model: 'local',
      messages: [user('Hello')],
    }))
    expect(server.headers[0]?.authorization).toBe('Bearer test-key')
  })

  it('maps thinking defaults to enable_thinking and reasoning_effort', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url, { reasoningEffort: 'high' })
    await drain(ctx.llm.stream({
      provider: 'vmlx',
      model: 'local',
      messages: [user('Hello')],
    }))
    const request = server.requests[0] as Record<string, unknown>
    expect(request.enable_thinking).toBe(true)
    expect(request.reasoning_effort).toBe('high')
  })

  it('sends enable_thinking false for effort off and omits reasoning_effort', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url, { reasoningEffort: 'off' })
    await drain(ctx.llm.stream({
      provider: 'vmlx',
      model: 'local',
      messages: [user('Hello')],
    }))
    const request = server.requests[0] as Record<string, unknown>
    expect(request.enable_thinking).toBe(false)
    expect(request.reasoning_effort).toBeUndefined()
  })

  it('omits thinking fields entirely when nothing is configured', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url)
    await drain(ctx.llm.stream({
      provider: 'vmlx',
      model: 'local',
      messages: [user('Hello')],
    }))
    const request = server.requests[0] as Record<string, unknown>
    expect(request.enable_thinking).toBeUndefined()
    expect(request.reasoning_effort).toBeUndefined()
  })

  it('forces thinking off for session-title calls', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url, { reasoningEffort: 'high' })
    await drain(ctx.llm.stream({
      provider: 'vmlx',
      model: 'local',
      purpose: 'session-title',
      messages: [user('Title it')],
    }))
    const request = server.requests[0] as Record<string, unknown>
    expect(request.enable_thinking).toBe(false)
    expect(request.reasoning_effort).toBeUndefined()
  })

  it('refuses a non-off effort on a thinking-disabled deployment before I/O', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url, { thinking: 'disabled', reasoningEffort: 'off' })
    const failure = await failureOf(ctx, {
      model: 'local',
      reasoningEffort: ReasoningEffortId('high'),
      messages: [user('Hello')],
    })
    expect(failure).toMatchObject({ code: 'UNSUPPORTED_REASONING_EFFORT' })
    expect(server.requests).toHaveLength(0)
  })

  it('serializes assistant history with reasoning passback and tool calls', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url)
    await drain(ctx.llm.stream({
      provider: 'vmlx',
      model: 'local',
      messages: [
        user('What is the weather?'),
        createMessage({
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'need a tool' },
            { type: 'text', text: 'Checking.' },
            { type: 'tool-call', id: ToolCallId('call_1'), name: 'get_weather', arguments: '{"location":"Tokyo"}' },
          ],
          source: { kind: 'model', provider: 'vmlx', model: 'local' },
        }),
        createMessage({
          role: 'user',
          content: [{ type: 'tool-result', toolCallId: ToolCallId('call_1'), content: [{ type: 'text', text: 'sunny' }] }],
          source: { kind: 'tool', callId: ToolCallId('call_1') },
        }),
      ],
    }))
    const request = server.requests[0] as { messages: Array<Record<string, unknown>> }
    expect(request.messages).toEqual([
      { role: 'user', content: 'What is the weather?' },
      {
        role: 'assistant',
        content: 'Checking.',
        reasoning_content: 'need a tool',
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'get_weather', arguments: '{"location":"Tokyo"}' },
        }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
    ])
  })

  it('sends "(no output)" for empty tool results', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url)
    await drain(ctx.llm.stream({
      provider: 'vmlx',
      model: 'local',
      messages: [createMessage({
        role: 'user',
        content: [{ type: 'tool-result', toolCallId: ToolCallId('call_1'), content: [] }],
        source: { kind: 'tool', callId: ToolCallId('call_1') },
      })],
    }))
    const request = server.requests[0] as { messages: Array<Record<string, unknown>> }
    expect(request.messages).toEqual([
      { role: 'tool', tool_call_id: 'call_1', content: '(no output)' },
    ])
  })

  it('projects image history into deterministic text-only placeholders', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url)
    await drain(ctx.llm.stream({
      provider: 'vmlx',
      model: 'local',
      messages: [createMessage({
        role: 'user',
        content: [
          { type: 'text', text: 'See:' },
          {
            type: 'image',
            attachment: {
              attachmentId: `sha256:${'a'.repeat(64)}`,
              mediaType: 'image/png',
              bytes: 3,
              width: 1,
              height: 1,
            } as unknown as ImageRef,
          },
        ],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    }))
    const request = server.requests[0] as { messages: Array<Record<string, unknown>> }
    expect(request.messages).toEqual([{
      role: 'user',
      content: 'See:[image omitted because this model accepts text only; attachment sha256:aaaaaaaa]',
    }])
  })
})

describe('streaming', () => {
  it('assembles a plain text completion with usage and finish', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'local', messages: [user('Hello')] })
    expect(result.message).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'hello' }],
    })
    expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 1, totalTokens: 4 })
    expect(result.finish).toEqual({ kind: 'stop' })
  })

  it('assembles reasoning deltas before visible text', async () => {
    const server = await mockServer([{ kind: 'sse', events: thinkingEvents }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'local', messages: [user('Solve it')] })
    expect(result.message.content).toEqual([
      { type: 'reasoning', text: 'Let me think step by step' },
      { type: 'text', text: 'Answer' },
    ])
    expect(result.finish).toEqual({ kind: 'stop' })
  })

  it('assembles tool calls with raw JSON arguments', async () => {
    const server = await mockServer([{ kind: 'sse', events: toolCallEvents }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'local', messages: [user('Weather?')] })
    expect(result.message.content).toEqual([{
      type: 'tool-call',
      id: 'call_1',
      name: 'get_weather',
      arguments: '{"location":"Tokyo"}',
    }])
    expect(result.finish).toEqual({ kind: 'tool-calls' })
  })

  it('maps a length finish to max-tokens', async () => {
    const server = await mockServer([{
      kind: 'sse',
      events: [
        '{"choices":[{"delta":{"content":"par"}}]}',
        '{"choices":[{"delta":{"content":""},"finish_reason":"length"}]}',
        '[DONE]',
      ],
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'local', messages: [user('Go')] })
    expect(result.finish).toEqual({ kind: 'max-tokens' })
  })

  it('reports disjoint cache-read usage', async () => {
    const server = await mockServer([{
      kind: 'sse',
      events: [
        '{"choices":[{"delta":{"content":"hi"}}]}',
        '{"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":5,"total_tokens":105,"prompt_tokens_details":{"cached_tokens":90}}}',
        '[DONE]',
      ],
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'local', messages: [user('Hi')] })
    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 105,
      cacheReadTokens: 90,
    })
  })

  it('emits nothing after finish and delivers usage before finish', async () => {
    const chunks: string[] = []
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url)
    for await (const chunk of ctx.llm.stream({
      provider: 'vmlx',
      model: 'local',
      messages: [user('Hello')],
    })) {
      chunks.push(chunk.type)
    }
    const usageIndex = chunks.indexOf('usage')
    const finishIndex = chunks.indexOf('finish')
    expect(usageIndex).toBeGreaterThanOrEqual(0)
    expect(finishIndex).toBeGreaterThan(usageIndex)
    expect(finishIndex).toBe(chunks.length - 1)
  })

  it('classifies a clean EOF before [DONE] as STREAM_CLOSED', async () => {
    const server = await mockServer([{ kind: 'end-early', events: textEvents.slice(0, 2) }])
    const ctx = await harness(server.url)
    const failure = await failureOf(ctx, { model: 'local', messages: [user('Hello')] })
    expect(failure).toMatchObject({ code: 'STREAM_CLOSED' })
  })

  it('classifies an abrupt socket close as TRANSPORT', async () => {
    const server = await mockServer([{ kind: 'close-early', events: textEvents.slice(0, 2) }])
    const ctx = await harness(server.url)
    const failure = await failureOf(ctx, { model: 'local', messages: [user('Hello')] })
    expect(failure).toMatchObject({ code: 'TRANSPORT' })
  })

  it('classifies a malformed payload as MALFORMED_RESPONSE', async () => {
    const server = await mockServer([{ kind: 'sse', events: ['not json', '[DONE]'] }])
    const ctx = await harness(server.url)
    const failure = await failureOf(ctx, { model: 'local', messages: [user('Hello')] })
    expect(failure).toMatchObject({ code: 'MALFORMED_RESPONSE' })
  })

  it('maps an empty completion to EMPTY_RESPONSE', async () => {
    const server = await mockServer([{
      kind: 'sse',
      events: [
        '{"choices":[{"delta":{"role":"assistant","content":null},"finish_reason":"stop"}]}',
        '[DONE]',
      ],
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'local', messages: [user('Hello')] })
    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'EMPTY_RESPONSE' } })
  })
})

describe('failures and recovery', () => {
  it.each([
    [401, 'AUTH'],
    [403, 'AUTH'],
    [429, 'RATE_LIMIT'],
    [500, 'SERVER'],
    [404, 'HTTP_404'],
  ])('maps HTTP %s to %s with the body message', async (status, code) => {
    const server = await mockServer([{
      kind: 'http-error',
      status,
      body: JSON.stringify({ error: { message: `failed with ${status}`, type: 't', code: 'c' } }),
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'local', messages: [user('Hello')] })
    expect(result.finish).toEqual({
      kind: 'error',
      failure: { message: `failed with ${status}`, code, status },
    })
  })

  it('maps a context-window rejection on 400', async () => {
    const server = await mockServer([{
      kind: 'http-error',
      status: 400,
      body: JSON.stringify({
        error: { message: 'This model maximum context length is 8192 tokens', code: 'context_length_exceeded' },
      }),
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'local', messages: [user('Hello')] })
    expect(result.finish).toMatchObject({
      kind: 'error',
      failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE },
    })
  })

  it('retains status, Retry-After seconds, and provider request id as structured facts', async () => {
    const server = await mockServer([{
      kind: 'http-error',
      status: 429,
      body: JSON.stringify({ error: { message: 'slow down' } }),
      headers: { 'retry-after': '2', 'x-request-id': 'req-429' },
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'local', messages: [user('Hello')] })
    expect(result.finish).toEqual({
      kind: 'error',
      failure: {
        message: 'slow down',
        code: 'RATE_LIMIT',
        status: 429,
        providerRetryAfterMs: 2_000,
        requestId: ProviderRequestId('req-429'),
      },
    })
  })

  it('parses a future Retry-After HTTP date', async () => {
    const now = 1_800_000_000_000
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const server = await mockServer([{
        kind: 'http-error',
        status: 503,
        body: JSON.stringify({ error: { message: 'come back later' } }),
        headers: { 'retry-after': new Date(now + 3_000).toUTCString() },
      }])
      const ctx = await harness(server.url)
      const result = await assemble(ctx, { model: 'local', messages: [user('Hello')] })
      expect(result.finish).toEqual({
        kind: 'error',
        failure: {
          message: 'come back later',
          code: 'SERVER',
          status: 503,
          providerRetryAfterMs: 3_000,
        },
      })
    } finally {
      dateNow.mockRestore()
    }
  })

  it('classifies a missing configured credential as MISSING_CREDENTIAL', async () => {
    vi.unstubAllEnvs()
    vi.stubEnv('DSH_HOME', testHome)
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmVmlx, { baseURL: 'http://127.0.0.1:1', apiKeyEnv: 'VMLX_API_KEY' })
    const failure = await failureOf(ctx, { model: 'local', messages: [user('Hello')] })
    expect(failure).toMatchObject({ code: 'MISSING_CREDENTIAL' })
  })

  it('classifies a connection failure as TRANSPORT', async () => {
    const ctx = await harness('http://127.0.0.1:1')
    const failure = await failureOf(ctx, { model: 'local', messages: [user('Hello')] })
    expect(failure).toMatchObject({ code: 'TRANSPORT' })
  })

  it('maps caller aborts to an aborted finish', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents, delayMs: 50 }])
    const ctx = await harness(server.url)
    const controller = new AbortController()
    const pending = assemble(ctx, {
      model: 'local',
      messages: [user('Hello')],
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 5)
    const result = await pending
    expect(result.finish).toMatchObject({ kind: 'aborted', failure: { code: 'ABORTED' } })
  })

  it('times out a stream that idles past the configured budget', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents, delayMs: 200 }])
    const ctx = await harness(server.url, { streamIdleTimeoutMs: 50 })
    const failure = await failureOf(ctx, { model: 'local', messages: [user('Hello')] })
    expect(failure).toMatchObject({ code: 'TIMEOUT' })
  })

  it('throws from the direct adapter for transport failures', async () => {
    const adapter = new LlmVmlx.VmlxAdapter({
      options: () => resolveAdapterOptions({ baseURL: 'http://127.0.0.1:1' }),
      resolveApiKey: () => Promise.resolve(undefined),
    })
    await expect(drain(adapter.stream({
      provider: 'vmlx',
      model: 'local',
      messages: [user('Hello')],
    }))).rejects.toMatchObject({ code: 'TRANSPORT' })
  })
})

describe('model metadata', () => {
  it('resolves the default catalog entry with connection defaults', async () => {
    const ctx = await harness('http://127.0.0.1:1')
    await expect(ctx.llm.resolveModelInfo('vmlx', 'local')).resolves.toMatchObject({
      provider: 'vmlx',
      id: 'local',
      name: 'Local model',
      inputModalities: ['text'],
      context: { contextWindow: 8192 },
      defaultMaxTokens: 4096,
      reasoning: {
        efforts: [
          { id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' },
        ],
      },
    })
  })

  it('advertises a configured default effort when one exists', async () => {
    const ctx = await harness('http://127.0.0.1:1', { reasoningEffort: 'high' })
    await expect(ctx.llm.resolveModelInfo('vmlx', 'local')).resolves.toMatchObject({
      reasoning: { defaultEffort: 'high' },
    })
  })

  it('locks efforts to off on a thinking-disabled deployment', async () => {
    const ctx = await harness('http://127.0.0.1:1', { thinking: 'disabled' })
    await expect(ctx.llm.resolveModelInfo('vmlx', 'local')).resolves.toMatchObject({
      reasoning: { efforts: [{ id: 'off' }], defaultEffort: 'off' },
    })
  })

  it('passes uncatalogued model ids through with text-only defaults', async () => {
    const ctx = await harness('http://127.0.0.1:1')
    await expect(ctx.llm.resolveModelInfo('vmlx', 'mlx-community/Llama-3.2-3B-Instruct-4bit'))
      .resolves.toMatchObject({
        provider: 'vmlx',
        id: 'mlx-community/Llama-3.2-3B-Instruct-4bit',
        name: 'mlx-community/Llama-3.2-3B-Instruct-4bit',
        inputModalities: ['text'],
        context: { contextWindow: 8192 },
        defaultMaxTokens: 4096,
      })
  })

  it('honors per-model catalog capacities', async () => {
    const ctx = await harness('http://127.0.0.1:1', {
      models: [{ id: 'big', contextWindow: 128_000, maxTokens: 16_384 }],
    })
    await expect(ctx.llm.resolveModelInfo('vmlx', 'big')).resolves.toMatchObject({
      context: { contextWindow: 128_000 },
      defaultMaxTokens: 16_384,
    })
  })

  it('lists the advisory catalog', async () => {
    const ctx = await harness('http://127.0.0.1:1')
    await expect(ctx.llm.listModels('vmlx')).resolves.toMatchObject([
      { provider: 'vmlx', id: 'local' },
    ])
  })

  it('exposes the resolved retry policy on the route', async () => {
    const ctx = await harness('http://127.0.0.1:1', { retryPolicy: { mode: 'normal', maxRetries: 2 } })
    expect(ctx.llm.providerRetryPolicy('vmlx')).toMatchObject({ mode: 'normal', maxRetries: 2 })
  })
})

describe('resolveAdapterOptions', () => {
  it('rejects a non-off effort with thinking disabled', () => {
    expect(() => resolveAdapterOptions({ thinking: 'disabled', reasoningEffort: 'high' }))
      .toThrow('llm-vmlx: only reasoningEffort "off" can be configured when thinking is disabled')
  })

  it('rejects an empty apiKeyEnv', () => {
    expect(() => resolveAdapterOptions({ apiKeyEnv: '' }))
      .toThrow('llm-vmlx: apiKeyEnv must be a non-empty environment-variable name when set')
  })

  it('defaults the endpoint to the local server', () => {
    expect(resolveAdapterOptions({})).toMatchObject({
      baseURL: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: undefined,
      maxTokens: 4096,
      defaultContextWindow: 8192,
      streamIdleTimeoutMs: 300_000,
    })
  })

  it('accepts an environment-sourced endpoint', () => {
    const environment = { get: (name: string) => name === 'VMLX_BASE_URL'
      ? { value: 'http://127.0.0.1:8080/v1' }
      : undefined } as Parameters<typeof resolveAdapterOptions>[1]
    expect(resolveAdapterOptions({}, environment)).toMatchObject({
      baseURL: 'http://127.0.0.1:8080/v1',
    })
  })

  it('rejects invalid stream idle budgets', () => {
    expect(() => resolveAdapterOptions({ streamIdleTimeoutMs: MAX_TIMER_DELAY_MS + 1 }))
      .toThrow('llm-vmlx: streamIdleTimeoutMs must be a positive finite number no greater than')
  })

  it('rejects duplicate catalog ids', () => {
    expect(() => resolveAdapterOptions({ models: [{ id: 'local' }, { id: 'local' }] }))
      .toThrow('llm-vmlx: duplicate catalog model "local"')
  })

  it('rejects invalid retry policies through the shared schema', () => {
    expect(() => resolveAdapterOptions({ retryPolicy: { mode: 'normal', maxRetries: -1 } }))
      .toThrow('llm-vmlx: retryPolicy.maxRetries must be a non-negative safe integer')
  })

  it('preserves the declared credential reference', () => {
    expect(resolveAdapterOptions({ apiKeyEnv: 'VMLX_API_KEY' }).apiKeyEnv).toBe('VMLX_API_KEY')
  })
})

describe('duplicate registration', () => {
  it('fails when the vmlx route is already registered', async () => {
    const ctx = await harness('http://127.0.0.1:1')
    await expect(ctx.plugin(LlmVmlx, { baseURL: 'http://127.0.0.1:1' }))
      .rejects.toMatchObject({ code: 'DUPLICATE_DIRECTORY' })
  })
})

describe('LlmError taxonomy', () => {
  it('uses the shared LlmError class', () => {
    expect(new LlmError('x', 'TEST').code).toBe('TEST')
  })
})
