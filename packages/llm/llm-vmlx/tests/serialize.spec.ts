import { describe, expect, it } from 'vitest'
import { ToolCallId, createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { serializeMessages, serializeRequest } from '../src/serialize.ts'

function user(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'plugin', plugin: 'test' },
  })
}

/** Assert that serialization refused the request with one stable code. */
function expectRefused(run: () => unknown, code: string): void {
  try {
    run()
    expect.unreachable('serialization should have refused the request')
  } catch (error) {
    expect((error as { code: string }).code).toBe(code)
  }
}

describe('serializeMessages', () => {
  it('maps system, user, assistant, and tool messages in order', () => {
    const wire = serializeMessages([
      createMessage({ role: 'system', content: [{ type: 'text', text: 'sys' }], source: { kind: 'plugin', plugin: 'x' } }),
      user('hi'),
      createMessage({ role: 'assistant', content: [{ type: 'text', text: 'hello' }], source: { kind: 'model', provider: 'vmlx', model: 'local' } }),
      createMessage({ role: 'user', content: [{ type: 'tool-result', toolCallId: ToolCallId('c1'), content: [{ type: 'text', text: 'ok' }] }], source: { kind: 'tool', callId: ToolCallId('c1') } }),
    ])
    expect(wire).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ])
  })

  it('splits a mixed user message into text plus standalone tool messages', () => {
    const wire = serializeMessages([createMessage({
      role: 'user',
      content: [
        { type: 'text', text: 'here is the result: ' },
        { type: 'tool-result', toolCallId: ToolCallId('c1'), content: [{ type: 'text', text: '42' }] },
      ],
      source: { kind: 'tool', callId: ToolCallId('c1') },
    })])
    expect(wire).toEqual([
      { role: 'user', content: 'here is the result: ' },
      { role: 'tool', tool_call_id: 'c1', content: '42' },
    ])
  })

  it('keeps assistant content as an empty string, never null', () => {
    const wire = serializeMessages([createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'f', arguments: '{}' }],
      source: { kind: 'model', provider: 'vmlx', model: 'local' },
    })])
    expect(wire[0]?.content).toBe('')
    expect(wire[0]?.tool_calls).toEqual([{
      id: 'c1',
      type: 'function',
      function: { name: 'f', arguments: '{}' },
    }])
  })

  it('passes reasoning content back verbatim', () => {
    const wire = serializeMessages([createMessage({
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'think think' },
        { type: 'text', text: 'answer' },
      ],
      source: { kind: 'model', provider: 'vmlx', model: 'local' },
    })])
    expect(wire[0]).toMatchObject({ content: 'answer', reasoning_content: 'think think' })
  })
})

describe('serializeRequest', () => {
  it('prefixes the system prompt as the first message', () => {
    const request = serializeRequest({
      provider: 'vmlx',
      model: 'local',
      system: 'Be brief.',
      messages: [user('hi')],
    })
    expect(request.messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'hi' },
    ])
  })

  it('omits optional sampling fields when unset', () => {
    const request = serializeRequest({
      provider: 'vmlx',
      model: 'local',
      messages: [user('hi')],
    })
    expect(request.temperature).toBeUndefined()
    expect(request.max_tokens).toBeUndefined()
    expect(request.stop).toBeUndefined()
    expect(request.tools).toBeUndefined()
    expect(request.enable_thinking).toBeUndefined()
    expect(request.reasoning_effort).toBeUndefined()
  })

  it('maps effort off to enable_thinking false without a wire effort', () => {
    const request = serializeRequest({
      provider: 'vmlx',
      model: 'local',
      messages: [user('hi')],
    }, { reasoningEffort: 'off' })
    expect(request.enable_thinking).toBe(false)
    expect(request.reasoning_effort).toBeUndefined()
  })

  it('maps low/high/max efforts to enable_thinking true plus the wire tier', () => {
    for (const effort of ['low', 'high', 'max'] as const) {
      const request = serializeRequest({
        provider: 'vmlx',
        model: 'local',
        messages: [user('hi')],
      }, { reasoningEffort: effort })
      expect(request.enable_thinking).toBe(true)
      expect(request.reasoning_effort).toBe(effort)
    }
  })

  it('maps a configured thinking policy onto the wire', () => {
    const enabled = serializeRequest({
      provider: 'vmlx',
      model: 'local',
      messages: [user('hi')],
    }, { thinking: 'enabled' })
    expect(enabled.enable_thinking).toBe(true)

    const disabled = serializeRequest({
      provider: 'vmlx',
      model: 'local',
      messages: [user('hi')],
    }, { thinking: 'disabled' })
    expect(disabled.enable_thinking).toBe(false)
  })

  it('lets a request-level effort override the default', () => {
    const request = serializeRequest({
      provider: 'vmlx',
      model: 'local',
      reasoningEffort: 'max' as never,
      messages: [user('hi')],
    }, { reasoningEffort: 'off' })
    expect(request.enable_thinking).toBe(true)
    expect(request.reasoning_effort).toBe('max')
  })

  it('throws UNSUPPORTED_REASONING_EFFORT for unknown efforts', () => {
    expectRefused(() => serializeRequest({
      provider: 'vmlx',
      model: 'local',
      reasoningEffort: 'ultra' as never,
      messages: [user('hi')],
    }), 'UNSUPPORTED_REASONING_EFFORT')
  })

  it('refuses a non-off effort when the deployment disabled thinking', () => {
    expectRefused(() => serializeRequest({
      provider: 'vmlx',
      model: 'local',
      reasoningEffort: 'high' as never,
      messages: [user('hi')],
    }, { thinking: 'disabled', reasoningEffort: 'off' }), 'UNSUPPORTED_REASONING_EFFORT')
  })

  it('forces thinking off for session-title calls', () => {
    const request = serializeRequest({
      provider: 'vmlx',
      model: 'local',
      purpose: 'session-title',
      messages: [user('hi')],
    }, { reasoningEffort: 'high' })
    expect(request.enable_thinking).toBe(false)
    expect(request.reasoning_effort).toBeUndefined()
  })
})
