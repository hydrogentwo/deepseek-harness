/**
 * Translate vMLX SSE payloads into harness `StreamChunk` values.
 *
 * vMLX follows the OpenAI chunk protocol with an optional `reasoning_content`
 * delta for models that emit thinking mode CoT. Finish and usage are deferred
 * to the `[DONE]` sentinel, handling both finish-attached and trailing
 * usage-only shapes while ensuring no chunk follows `finish`.
 *
 * @module dsh-llm-vmlx/translate
 */

import { ToolCallId, EMPTY_RESPONSE_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, FinishReason, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { DONE } from './sse.ts'
import type { WireChunk, WireUsage } from './types.ts'

/** One open block under assembly. */
interface OpenBlock {
  index: number
  kind: 'text' | 'reasoning' | 'tool-call'
  text: string
  /** tool-call only */
  callId?: string
  name?: string
}

/**
 * Map the wire `finish_reason` vocabulary to the harness `FinishReason`.
 * @param reason - the wire `finish_reason` string.
 * @returns the mapped reason; unrecognized values become an `error` finish.
 */
export function mapFinishReason(reason: string): FinishReason {
  switch (reason) {
    case 'stop': return { kind: 'stop' }
    case 'tool_calls': return { kind: 'tool-calls' }
    case 'length': return { kind: 'max-tokens' }
    default:
      return {
        kind: 'error',
        failure: { message: `model stopped: ${reason}`, code: reason.toUpperCase() },
      }
  }
}

/**
 * Map wire usage fields to disjoint harness counts.
 *
 * vMLX reports `prompt_tokens_details.cached_tokens` for prefix-cache hits;
 * when present, we subtract them from `inputTokens` to keep the harness
 * disjoint-count convention (billed input = inputTokens + cacheReadTokens).
 * @param usage - wire usage from the finish chunk or trailing usage-only chunk.
 * @returns harness `TokenUsage` with disjoint counts.
 */
export function mapUsage(usage: WireUsage): TokenUsage {
  const cacheRead = usage.prompt_tokens_details?.cached_tokens
  const reasoning = usage.completion_tokens_details?.reasoning_tokens
  const combined = usage.prompt_tokens + usage.completion_tokens
  const hasExactTotal = Number.isSafeInteger(usage.prompt_tokens)
    && usage.prompt_tokens >= 0
    && Number.isSafeInteger(usage.completion_tokens)
    && usage.completion_tokens >= 0
    && Number.isSafeInteger(combined)
    && (usage.total_tokens === undefined || usage.total_tokens === combined)
  return {
    inputTokens: usage.prompt_tokens - (cacheRead ?? 0),
    outputTokens: usage.completion_tokens,
    ...hasExactTotal ? { totalTokens: combined } : {},
    ...cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {},
    ...reasoning !== undefined ? { reasoningTokens: reasoning } : {},
  }
}

/** Assemble the final `ContentBlock` for one open block. */
function closeBlock(block: OpenBlock): ContentBlock {
  switch (block.kind) {
    case 'text': return { type: 'text', text: block.text }
    case 'reasoning': return { type: 'reasoning', text: block.text }
    case 'tool-call': return {
      type: 'tool-call',
      id: ToolCallId(block.callId ?? ''),
      name: block.name ?? '',
      arguments: block.text,
    }
  }
}

/**
 * Translate a vMLX SSE data-payload stream into harness `StreamChunk` values.
 *
 * Implements the protocol obligations from `docs/cookbook/adding-an-llm-adapter.md`:
 * - `usage` emitted before `finish`; nothing after `finish`.
 * - Tool-call `arguments` are raw JSON strings; fragments arrive as `argumentsDelta`.
 * - Block `index`es are allocated in first-seen stream order.
 * - `[DONE]` flushes the deferred finish/usage.
 * @param payloads - raw SSE data payloads, `[DONE]` last.
 * @returns harness `StreamChunk` sequence.
 */
export async function* translate(payloads: AsyncIterable<string>): AsyncGenerator<StreamChunk> {
  const blocks = new Map<number, OpenBlock>()
  let blockSeq = 0
  let pendingFinish: FinishReason | undefined
  let pendingUsage: WireUsage | undefined

  for await (const payload of payloads) {
    if (payload === DONE) {
      // Flush deferred finish and usage.
      for (const block of blocks.values()) {
        yield { type: 'block-end', index: block.index, block: closeBlock(block) }
      }
      blocks.clear()
      if (pendingUsage !== undefined) {
        yield { type: 'usage', usage: mapUsage(pendingUsage) }
      }
      yield { type: 'finish', finish: pendingFinish ?? { kind: 'stop' } }
      return
    }

    let chunk: WireChunk
    try {
      chunk = JSON.parse(payload) as WireChunk
    } catch {
      throw new LlmError(`Malformed SSE payload: ${payload.slice(0, 200)}`, 'MALFORMED_RESPONSE')
    }

    // Capture trailing usage before flushing finish.
    if (chunk.usage != null) pendingUsage = chunk.usage

    for (const choice of chunk.choices ?? []) {
      // Capture finish_reason but defer its emission until [DONE].
      if (choice.finish_reason != null && choice.finish_reason.length > 0) {
        pendingFinish = mapFinishReason(choice.finish_reason)
      }

      const delta = choice.delta
      if (delta === undefined) continue

      // Reasoning delta (vMLX `reasoning_content`).
      if (delta.reasoning_content != null && delta.reasoning_content.length > 0) {
        const existingReasoning = [...blocks.values()].find(b => b.kind === 'reasoning')
        if (existingReasoning !== undefined) {
          existingReasoning.text += delta.reasoning_content
          yield { type: 'block-delta', index: existingReasoning.index, textDelta: delta.reasoning_content }
        } else {
          const index = blockSeq++
          blocks.set(index, { index, kind: 'reasoning', text: delta.reasoning_content })
          yield { type: 'block-start', index, block: { type: 'reasoning', text: '' } }
          yield { type: 'block-delta', index, textDelta: delta.reasoning_content }
        }
      }

      // Text delta.
      if (delta.content != null && delta.content.length > 0) {
        const existingText = [...blocks.values()].find(b => b.kind === 'text')
        if (existingText !== undefined) {
          existingText.text += delta.content
          yield { type: 'block-delta', index: existingText.index, textDelta: delta.content }
        } else {
          const index = blockSeq++
          blocks.set(index, { index, kind: 'text', text: delta.content })
          yield { type: 'block-start', index, block: { type: 'text', text: '' } }
          yield { type: 'block-delta', index, textDelta: delta.content }
        }
      }

      // Tool-call deltas.
      for (const tc of delta.tool_calls ?? []) {
        const existing = blocks.get(tc.index)
        if (existing !== undefined) {
          // Subsequent fragments: accumulate arguments only.
          const argFragment = tc.function?.arguments ?? ''
          if (argFragment.length > 0) {
            existing.text += argFragment
            yield { type: 'block-delta', index: existing.index, argumentsDelta: argFragment }
          }
        } else {
          // First fragment of a new tool call.
          const index = blockSeq++
          const block: OpenBlock = {
            index,
            kind: 'tool-call',
            text: tc.function?.arguments ?? '',
            callId: tc.id ?? '',
            name: tc.function?.name ?? '',
          }
          blocks.set(tc.index, block)
          yield {
            type: 'block-start',
            index,
            block: { type: 'tool-call', id: ToolCallId(block.callId!), name: block.name!, arguments: '' },
          }
          if (block.text.length > 0) {
            yield { type: 'block-delta', index, argumentsDelta: block.text }
          }
        }
      }
    }
  }

  // Stream ended without [DONE] — this path is only hit if parseSse is
  // bypassed; parseSse already throws STREAM_CLOSED in that case.
  throw new LlmError('SSE stream ended without [DONE]', 'STREAM_CLOSED')
}

/**
 * Assert that at least one content block was emitted before `finish`.
 *
 * vMLX streams with no text and no tool calls are considered empty responses;
 * callers may retry on `EMPTY_RESPONSE`.
 * @param chunks - all chunks up to and including `finish`.
 */
export function assertNonEmpty(chunks: readonly StreamChunk[]): void {
  const hasContent = chunks.some(c => c.type === 'block-start')
  if (!hasContent) {
    throw new LlmError('vMLX returned an empty response', EMPTY_RESPONSE_CODE)
  }
}
