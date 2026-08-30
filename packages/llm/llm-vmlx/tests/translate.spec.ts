import { describe, expect, it } from 'vitest'
import { EMPTY_RESPONSE_CODE } from '@deepseek-ai/dsh-llm'
import { mapFinishReason, mapUsage, translate } from '../src/translate.ts'

async function collect(payloads: string[]): Promise<unknown[]> {
  const chunks: unknown[] = []
  async function* source(): AsyncGenerator<string> {
    yield* payloads
  }
  for await (const chunk of translate(source())) chunks.push(chunk)
  return chunks
}

describe('mapFinishReason', () => {
  it('maps the three OpenAI vocabulary values', () => {
    expect(mapFinishReason('stop')).toEqual({ kind: 'stop' })
    expect(mapFinishReason('tool_calls')).toEqual({ kind: 'tool-calls' })
    expect(mapFinishReason('length')).toEqual({ kind: 'max-tokens' })
  })

  it('maps unknown values to an error finish with the uppercased code', () => {
    expect(mapFinishReason('content_filter')).toEqual({
      kind: 'error',
      failure: { message: 'model stopped: content_filter', code: 'CONTENT_FILTER' },
    })
  })
})

describe('mapUsage', () => {
  it('keeps disjoint counts and an exact total', () => {
    expect(mapUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 })).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    })
  })

  it('subtracts cache reads from input and reports them separately', () => {
    expect(mapUsage({
      prompt_tokens: 100,
      completion_tokens: 5,
      total_tokens: 105,
      prompt_tokens_details: { cached_tokens: 90 },
    })).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 105,
      cacheReadTokens: 90,
    })
  })

  it('reports reasoning tokens when the provider details them', () => {
    expect(mapUsage({
      prompt_tokens: 4,
      completion_tokens: 9,
      completion_tokens_details: { reasoning_tokens: 7 },
    })).toEqual({
      inputTokens: 4,
      outputTokens: 9,
      totalTokens: 13,
      reasoningTokens: 7,
    })
  })

  it('omits totalTokens when a supplied total disagrees', () => {
    expect(mapUsage({ prompt_tokens: 4, completion_tokens: 9, total_tokens: 99 })).toEqual({
      inputTokens: 4,
      outputTokens: 9,
    })
  })
})

describe('translate', () => {
  it('translates a plain text completion with deferred finish and usage', async () => {
    const chunks = await collect([
      '{"choices":[{"delta":{"role":"assistant","content":null,"reasoning_content":""}}]}',
      '{"choices":[{"delta":{"content":"hi"}}]}',
      '{"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
      '[DONE]',
    ])
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'hi' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'hi' } },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })

  it('interleaves reasoning and text blocks', async () => {
    const chunks = await collect([
      '{"choices":[{"delta":{"reasoning_content":"think"}}]}',
      '{"choices":[{"delta":{"content":"answer"}}]}',
      '{"choices":[{"delta":{"finish_reason":"stop"}}]}',
      '[DONE]',
    ])
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'think' },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 'answer' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'think' } },
      { type: 'block-end', index: 1, block: { type: 'text', text: 'answer' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })

  it('accumulates tool-call fragments into raw JSON arguments', async () => {
    const chunks = await collect([
      '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"f","arguments":""}}]}}]}',
      '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"a\\":"}}]}}]}',
      '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}}]}',
      '{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '[DONE]',
    ])
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'c1', name: 'f', argumentsDelta: '' },
      { type: 'tool-call-delta', index: 0, id: 'c1', name: 'f', argumentsDelta: '{"a":' },
      { type: 'tool-call-delta', index: 0, id: 'c1', name: 'f', argumentsDelta: '1}' },
      { type: 'block-end', index: 0, block: {
        type: 'tool-call',
        id: 'c1',
        name: 'f',
        arguments: '{"a":1}',
      } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ])
  })

  it('treats an empty completion as EMPTY_RESPONSE', async () => {
    const chunks = await collect([
      '{"choices":[{"delta":{"role":"assistant","content":null},"finish_reason":"stop"}]}',
      '[DONE]',
    ])
    const finish = chunks.at(-1) as { type: 'finish'; reason: { kind: string; failure: { code: string } } }
    expect(finish.type).toBe('finish')
    expect(finish.reason.kind).toBe('error')
    expect(finish.reason.failure.code).toBe(EMPTY_RESPONSE_CODE)
  })

  it('throws MALFORMED_RESPONSE on a malformed payload', async () => {
    await expect(collect(['not json', '[DONE]'])).rejects.toMatchObject({ code: 'MALFORMED_RESPONSE' })
  })

  it('throws STREAM_CLOSED when the source ends without [DONE]', async () => {
    await expect(collect(['{"choices":[]}'])).rejects.toMatchObject({ code: 'STREAM_CLOSED' })
  })

  it('does not open a reasoning block for an empty first delta', async () => {
    const chunks = await collect([
      '{"choices":[{"delta":{"role":"assistant","reasoning_content":""}}]}',
      '{"choices":[{"delta":{"finish_reason":"stop"}}]}',
      '[DONE]',
    ])
    expect(chunks).toEqual([
      { type: 'finish', reason: { kind: 'error', failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE } } },
    ])
  })

  it('keeps the latest usage when a trailing usage-only chunk arrives', async () => {
    const chunks = await collect([
      '{"choices":[{"delta":{"content":"hi"}}]}',
      '{"choices":[{"delta":{"finish_reason":"stop"}}]}',
      '{"usage":{"prompt_tokens":7,"completion_tokens":2}}',
      '[DONE]',
    ])
    const usage = chunks.find(chunk => (chunk as { type: string }).type === 'usage') as {
      usage: { inputTokens: number; outputTokens: number }
    }
    expect(usage.usage).toEqual({ inputTokens: 7, outputTokens: 2, totalTokens: 9 })
  })
})
