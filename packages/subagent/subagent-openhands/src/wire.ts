/**
 * Read-only projection of the official OpenHands CLI `--headless --json`
 * child stream: newline-delimited OpenHands SDK events. The wire keeps the
 * agent's final assistant text, the terminal `FinishAction`, and safe
 * `AgentErrorEvent` detail; every other event kind is progress this provider
 * does not need for the shared subagent result contract.
 *
 * @module @deepseek-ai/dsh-subagent-openhands/wire
 */

import type { Readable } from 'node:stream'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** One text content block of an OpenHands `Message.content` sequence. */
interface WireTextContent {
  readonly type?: unknown
  readonly text?: unknown
}

/**
 * One parsed JSONL line. Fields are process-boundary `unknown`s; each accessor
 * narrows to exactly the shape this wire reads and ignores the rest.
 */
export interface WireEvent {
  readonly kind?: unknown
  readonly source?: unknown
  readonly llm_message?: unknown
  readonly action?: unknown
  readonly error?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Extract assistant-visible text from an OpenHands `Message.content` value.
 * @param content - a plain string, or a block sequence whose `text` blocks carry the message.
 * @returns the concatenated text-block text, or `undefined` when absent or empty.
 */
function messageText(content: unknown): string | undefined {
  let text: string | undefined
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    let joined = ''
    for (const block of content as readonly unknown[]) {
      if (!isRecord(block)) continue
      const candidate = block as WireTextContent
      if (candidate.type !== 'text' || typeof candidate.text !== 'string') continue
      joined += candidate.text
    }
    text = joined
  }
  if (text === undefined || text.trim().length === 0) return undefined
  return text
}

/** Observe-only state the wire accumulates for the run settlement. */
export interface WireFacts {
  /** The last non-empty agent `MessageEvent` text, when one arrived. */
  readonly lastAgentText: string | undefined
  /** Whether an `ActionEvent` carried a terminal `FinishAction`. */
  readonly finished: boolean
  /** The `FinishAction` message, when the action supplied a non-empty one. */
  readonly finishMessage: string | undefined
  /** The last `AgentErrorEvent` scaffold error text, when one arrived. */
  readonly errorDetail: string | undefined
}

/**
 * Incremental reader for the child's JSONL stdout. Lines that are not a
 * single JSON object — the CLI's documented plain-text status lines such as
 * `Agent is working`, the summary box, `Conversation ID:`, and `Goodbye!` —
 * are not events and are ignored, as are malformed JSON lines, because
 * neither can change the terminal facts this wire owes the run.
 */
export class OpenhandsCliWire {
  private buffer = ''
  private readonly facts: {
    lastAgentText: string | undefined
    finished: boolean
    finishMessage: string | undefined
    errorDetail: string | undefined
  } = {
    lastAgentText: undefined,
    finished: false,
    finishMessage: undefined,
    errorDetail: undefined,
  }

  /**
   * Begin observing the child's stdout.
   * @param stdout - the collected piped stdout of the headless CLI child.
   */
  constructor(private readonly stdout: Readable) {}

  /** Attach the stream listener. Call once per child. */
  start(): void {
    this.stdout.on('data', (chunk: Buffer | string) => {
      this.buffer += typeof chunk === 'string' ? chunk : chunk.toString()
      for (;;) {
        const newline = this.buffer.indexOf('\n')
        if (newline < 0) break
        const line = this.buffer.slice(0, newline)
        this.buffer = this.buffer.slice(newline + 1)
        if (line.trim().length > 0) this.consume(line)
      }
    })
  }

  /** Detach the stream listener; buffered partial lines are discarded. */
  stop(): void {
    this.stdout.removeAllListeners('data')
  }

  private consume(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      // Plain-text status lines are documented CLI output, not events.
      return
    }
    if (!isRecord(parsed)) return
    this.observe(parsed as WireEvent)
  }

  private observe(event: WireEvent): void {
    switch (event.kind) {
      case 'MessageEvent': {
        if (event.source !== 'agent') return
        if (!isRecord(event.llm_message)) return
        const text = messageText((event.llm_message as Record<string, unknown>).content)
        if (text !== undefined) this.facts.lastAgentText = text
        return
      }
      case 'ActionEvent': {
        if (!isRecord(event.action)) return
        const action = event.action as Record<string, unknown>
        if (action.kind !== 'FinishAction') return
        this.facts.finished = true
        if (typeof action.message === 'string' && action.message.trim().length > 0) {
          this.facts.finishMessage = action.message
        }
        return
      }
      case 'AgentErrorEvent': {
        if (typeof event.error === 'string' && event.error.trim().length > 0) {
          this.facts.errorDetail = event.error
        }
        return
      }
      default:
        // Observation, state-update, and condensation events carry no fact
        // this wire owes the run settlement.
        return
    }
  }

  /** Snapshot the accumulated terminal facts. */
  collectFacts(): WireFacts {
    return { ...this.facts }
  }

  /**
   * Project the selected final answer: the `FinishAction` message when the
   * action supplied one, else the last non-empty agent message text.
   */
  collectOutput(): ContentBlock[] {
    const answer = this.facts.finishMessage ?? this.facts.lastAgentText
    return answer === undefined ? [] : [{ type: 'text', text: answer }]
  }
}
