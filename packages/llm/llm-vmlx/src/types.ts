/**
 * vMLX OpenAI-compatible chat-completions wire format. Types only.
 *
 * vMLX exposes a strict superset of the OpenAI chat-completions SSE wire
 * format at `POST {baseURL}/v1/chat/completions`. The request and chunk shapes
 * match OpenAI's; the optional `enable_thinking` extension is vMLX-specific.
 *
 * @module dsh-llm-vmlx/types
 */

/** Request body for `POST {baseURL}/v1/chat/completions`. */
export interface WireRequest {
  model: string
  messages: WireMessage[]
  stream: true
  stream_options: { include_usage: true }
  /** vMLX thinking-mode toggle. */
  enable_thinking?: boolean
  tools?: WireTool[]
  temperature?: number
  max_tokens?: number
  stop?: string[]
}

/** System-role message. */
export interface WireSystemMessage {
  role: 'system'
  content: string
}

/** User-role message: plain text for vMLX local inference. */
export interface WireUserMessage {
  role: 'user'
  content: string
}

/** Tool-role message: result of one tool call, keyed by its call id. */
export interface WireToolMessage {
  role: 'tool'
  tool_call_id: string
  content: string
}

/**
 * Assistant-role history message. Sends an empty string rather than null on
 * tool-call-only turns for gateway compatibility.
 */
export interface WireAssistantMessage {
  role: 'assistant'
  content: string | null
  tool_calls?: WireToolCall[]
}

/** One entry of the request `messages` array, discriminated on `role`. */
export type WireMessage =
  | WireSystemMessage
  | WireUserMessage
  | WireAssistantMessage
  | WireToolMessage

/** A completed tool call replayed on an assistant history message. */
export interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/** One entry of the request `tools` array. */
export interface WireTool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

/** One parsed SSE `data:` payload (a chat.completion.chunk). */
export interface WireChunk {
  choices?: WireChoice[]
  /** Usage arrives attached to the finish chunk or as a trailing chunk. */
  usage?: WireUsage | null
}

/** One streamed choice; `finish_reason` is non-null only on its terminal chunk. */
export interface WireChoice {
  delta?: WireDelta
  finish_reason?: string | null
}

/** Incremental content of one streamed choice. */
export interface WireDelta {
  role?: string
  content?: string | null
  /**
   * Thinking-mode CoT extracted by vMLX's built-in `<think>` block parser.
   * Present only when `enable_thinking` was sent and the model emits CoT.
   */
  reasoning_content?: string | null
  tool_calls?: WireToolCallDelta[]
}

/** A streamed fragment of one tool call; fragments sharing an `index` concatenate into one call. */
export interface WireToolCallDelta {
  /** Disambiguates parallel tool calls; stable across a call's deltas. */
  index: number
  /** Present on the first delta of each call only. */
  id?: string
  type?: 'function'
  function?: {
    /** Present on the first delta of each call only. */
    name?: string
    /** Argument JSON fragment; concatenate across deltas. */
    arguments?: string
  }
}

/**
 * Wire token accounting.
 * `prompt_tokens` may or may not include cache hits depending on vMLX version;
 * we treat them as non-disjoint and report a conservative total when available.
 */
export interface WireUsage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
  completion_tokens_details?: { reasoning_tokens?: number }
}

/** Non-2xx error body. */
export interface WireError {
  error?: { message?: string; type?: string; code?: string }
}
