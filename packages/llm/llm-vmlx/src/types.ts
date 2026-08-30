/**
 * Wire-level types for the vMLX (OpenAI-compatible) chat-completions protocol.
 * vMLX accepts the standard OpenAI request vocabulary plus the DeepSeek-style
 * thinking extensions (`enable_thinking`, `reasoning_effort`,
 * `max_thinking_tokens`) and reports OpenAI-style stream chunks with
 * `delta.reasoning_content` for thinking models.
 *
 * @module dsh-llm-vmlx/types
 */

/** One tool schema in the OpenAI `tools` field. */
export interface WireTool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

/** One assistant tool-call payload in history. */
export interface WireToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

/**
 * One chat message. `reasoning_content` is the vMLX extension carrying a prior
 * assistant turn's thinking text back to the model, mirroring DeepSeek's
 * chat-completions dialect; `tool_calls` and `tool_call_id` follow OpenAI.
 */
export interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  tool_call_id?: string
  reasoning_content?: string
  tool_calls?: WireToolCall[]
}

/**
 * The chat-completions request body. Always streaming with usage reporting
 * on; optional fields are omitted rather than sent as null so provider
 * defaults apply. `enable_thinking` is the vMLX top-level thinking switch and
 * `reasoning_effort` one of the model-template tiers (`low`, `high`, `max`).
 */
export interface WireRequest {
  model: string
  messages: WireMessage[]
  tools?: WireTool[]
  temperature?: number
  max_tokens?: number
  stop?: string[]
  stream: true
  stream_options: { include_usage: true }
  enable_thinking?: boolean
  reasoning_effort?: 'low' | 'high' | 'max'
}

/** One streamed tool-call delta; `index` correlates fragments of one call. */
export interface WireToolCallDelta {
  index: number
  id?: string
  function?: { name?: string; arguments?: string }
}

/** One streamed completion delta. */
export interface WireDelta {
  role?: string
  content?: string | null
  /** vMLX thinking stream: present only while a thinking model is reasoning. */
  reasoning_content?: string | null
  tool_calls?: WireToolCallDelta[]
}

/** One streamed choice; `finish_reason` appears once, on the final chunk. */
export interface WireChoice {
  index?: number
  delta?: WireDelta
  finish_reason?: string | null
}

/** Token usage as reported by vMLX; `cached_tokens` is a disjoint cache read. */
export interface WireUsage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
  completion_tokens_details?: { reasoning_tokens?: number }
}

/** One SSE data payload of a streaming chat completion. */
export interface WireChunk {
  id?: string
  choices?: WireChoice[]
  usage?: WireUsage
}

/** The JSON error body vMLX returns on non-2xx chat responses. */
export interface WireErrorBody {
  error?: {
    message?: string
    code?: string
    type?: string
  }
}

/** One entry of vMLX's OpenAI-compatible `GET /v1/models` reply. */
export interface WireModelInfo {
  id: string
  /** Common gateway extensions; vMLX itself currently lists ids only. */
  name?: string
  display_name?: string
  context_window?: number
  context_length?: number
  max_tokens?: number
  max_output_tokens?: number
}

/** The `GET /v1/models` reply body. */
export interface WireModelsResponse {
  data?: WireModelInfo[]
}
