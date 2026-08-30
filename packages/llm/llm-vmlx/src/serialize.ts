/**
 * Serialize harness messages into vMLX chat-completions wire format.
 *
 * vMLX accepts any OpenAI-compatible text request. This serializer handles the
 * harness message vocabulary (system, user, assistant with tool calls, tool
 * results) and maps them to the vMLX wire shapes. Image content is not
 * supported: vMLX vision models accept images but this adapter targets text
 * LLMs; attempting to send image content throws `UNSUPPORTED_CONTENT`.
 *
 * @module dsh-llm-vmlx/serialize
 */

import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, Message, ToolSchema } from '@deepseek-ai/dsh-llm'
import type {
  WireAssistantMessage,
  WireMessage,
  WireRequest,
  WireTool,
} from './types.ts'

/** Adapter-level request defaults from plugin config. */
export interface RequestDefaults {
  /** When true, vMLX's built-in `<think>` parser is enabled for supported models. */
  enableThinking?: boolean
}

/** Flatten the text blocks of a message content array. */
function flattenText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((b: ContentBlock): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b: Extract<ContentBlock, { type: 'text' }>) => b.text)
    .join('')
}

/** Reject image content, which this adapter does not support. */
function assertTextOnly(blocks: readonly ContentBlock[]): void {
  if (blocks.some((b: ContentBlock) => b.type === 'image')) {
    throw new LlmError(
      'The vMLX adapter does not support image content; start a text-only model or switch to a vision-capable adapter.',
      'UNSUPPORTED_CONTENT',
    )
  }
}

/**
 * Serialize harness messages into vMLX wire messages.
 * @param messages - harness message history in turn order.
 * @returns ordered wire messages ready to send.
 */
function serializeMessages(messages: readonly Message[]): WireMessage[] {
  const wire: WireMessage[] = []

  for (const message of messages) {
    switch (message.role) {
      case 'system':
        assertTextOnly(message.content)
        wire.push({ role: 'system', content: flattenText(message.content) })
        break

      case 'user':
        assertTextOnly(message.content)
        wire.push({ role: 'user', content: flattenText(message.content) })
        break

      case 'assistant': {
        assertTextOnly(message.content.filter((b: ContentBlock) => b.type !== 'tool-call'))
        const text = flattenText(message.content)
        const calls = message.content
          .filter((b: ContentBlock): b is Extract<ContentBlock, { type: 'tool-call' }> => b.type === 'tool-call')
        const assistantMsg: WireAssistantMessage = {
          role: 'assistant',
          content: text.length > 0 ? text : (calls.length > 0 ? '' : null),
          ...calls.length > 0
            ? {
              tool_calls: calls.map((c: Extract<ContentBlock, { type: 'tool-call' }>) => ({
                id: c.id,
                type: 'function' as const,
                function: { name: c.name, arguments: c.arguments },
              })),
            }
            : {},
        }
        wire.push(assistantMsg)
        break
      }

      case 'tool': {
        for (const block of message.content) {
          if (block.type !== 'tool-result') continue
          assertTextOnly(block.content)
          wire.push({
            role: 'tool',
            tool_call_id: block.toolCallId,
            content: flattenText(block.content),
          })
        }
        break
      }

      // Merge-extensible: unknown roles fall through silently.
    }
  }

  return wire
}

/**
 * Build the vMLX wire request from harness `GenerateOptions`.
 * @param options - assembled model-request options from the agent loop.
 * @param defaults - adapter-level defaults from plugin config.
 * @returns the vMLX request body ready to JSON-serialize.
 */
export function serializeRequest(options: GenerateOptions, defaults: RequestDefaults): WireRequest {
  const messages = serializeMessages(options.messages)

  const tools: WireTool[] | undefined = options.tools !== undefined && options.tools.length > 0
    ? options.tools.map((t: ToolSchema) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }))
    : undefined

  const enableThinking = defaults.enableThinking === true ? true : undefined

  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...enableThinking !== undefined ? { enable_thinking: enableThinking } : {},
    ...tools !== undefined ? { tools } : {},
    ...options.temperature !== undefined ? { temperature: options.temperature } : {},
    ...options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {},
    ...options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {},
  }
}
