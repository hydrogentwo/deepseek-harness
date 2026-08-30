/**
 * Decode a vMLX SSE byte stream into event `data` payloads.
 *
 * vMLX follows the OpenAI SSE framing convention: each chunk is a
 * `data: {json}` line, terminated by a blank line, and the stream ends with
 * `data: [DONE]` after the last chunk.
 *
 * @module dsh-llm-vmlx/sse
 */

import { EventSourceParserStream } from 'eventsource-parser/stream'
import { LlmError } from '@deepseek-ai/dsh-llm'

/** Terminal SSE payload sent by vMLX (and OpenAI) after the last chunk. */
export const DONE = '[DONE]'

/**
 * Parse a vMLX SSE byte stream into data payloads.
 *
 * Yields every `data:` payload including the `[DONE]` sentinel; throws
 * `LlmError('STREAM_CLOSED')` when the stream ends without it.
 * @param stream - raw SSE bytes from the vMLX server.
 * @param onComment - optional transport-activity callback.
 * @returns each event's data payload in arrival order, `[DONE]` last.
 */
export async function* parseSse(
  stream: ReadableStream<BufferSource>,
  onComment?: (comment: string) => void,
): AsyncGenerator<string> {
  const events = stream
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream({ onComment }))
  for await (const { data } of events) {
    yield data
    if (data === DONE) return
  }
  throw new LlmError('SSE stream ended without [DONE]', 'STREAM_CLOSED')
}
