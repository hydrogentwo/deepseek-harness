/**
 * `VmlxAdapter`: fetch + SSE against a vMLX OpenAI-compatible
 * chat-completions endpoint, emitting harness `StreamChunk` values.
 *
 * vMLX exposes the standard OpenAI streaming chat-completions API at
 * `POST {baseURL}/v1/chat/completions` with the optional `enable_thinking`
 * extension for models that support reasoning mode.
 *
 * The adapter is transport-only: connection facts arrive through a thunk
 * resolved once per operation and the bearer token (optional for local vMLX)
 * through a per-request resolver.
 *
 * @module dsh-llm-vmlx/adapter
 */

import { LlmAdapter, LlmError, attributionHeaders, EMPTY_RESPONSE_CODE } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { serializeRequest } from './serialize.ts'
import { parseSse } from './sse.ts'
import { translate } from './translate.ts'
import type { WireError } from './types.ts'

/** Stable code for a vMLX stream idle timeout. */
const STREAM_IDLE_TIMEOUT_CODE = 'TIMEOUT'

/** One optional model entry advertised in the vMLX provider catalog. */
export interface VmlxCatalogModel {
  /** Model id accepted by the configured vMLX endpoint (HuggingFace repo or local alias). */
  id: string
  /** Selector label; defaults to `id`. */
  name?: string
  /** Optional user-facing description for selectors. */
  description?: string
  /** Known context window capacity; omitted when unknown. */
  contextWindow?: number
  /** Per-request output cap for this model; omission falls back to the profile's `maxTokens`. */
  maxTokens?: number
}

/**
 * Validated connection facts for one vMLX operation.
 *
 * The plugin's `resolveOptions` is the one explicit resolve step producing
 * this shape; the adapter trusts it and re-reads it per operation.
 */
export interface VmlxConnectionOptions {
  /** vMLX server base URL, e.g. `http://localhost:8000`. The adapter appends `/v1/chat/completions`. */
  baseURL: string
  /** Optional API key; vMLX local servers accept requests without authentication. */
  apiKey?: string
  /** Whether to send `enable_thinking: true` on every request. */
  enableThinking: boolean
  /** Default per-request output cap; explicit request values win. */
  maxTokens: number
  /** Context capacity fallback for models without an exact value. */
  defaultContextWindow: number
  /** Advisory models shown in discovery surfaces. */
  models: readonly VmlxCatalogModel[]
  /** Maximum idle interval while one stream read is outstanding. */
  streamIdleTimeoutMs: number
  /** Provider-owned model-request retry policy, already resolved. */
  retryPolicy: ResolvedRetryPolicy
}

/** Constructor options for {@link VmlxAdapter}. */
export interface VmlxAdapterOptions {
  /** Current validated connection facts; called once per operation. */
  options: () => VmlxConnectionOptions
}

/**
 * Lightweight direct fetch adapter for vMLX's OpenAI-compatible streaming
 * chat-completions endpoint.
 */
export class VmlxAdapter extends LlmAdapter {
  constructor(private readonly config: VmlxAdapterOptions) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'vMLX (local)' }
  }

  override providerRetryPolicy(_route: string): ResolvedRetryPolicy {
    return this.config.options().retryPolicy
  }

  override listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(
      this.config.options().models.map(m => ({
        id: m.id,
        name: m.name ?? m.id,
        ...m.description !== undefined ? { description: m.description } : {},
      } satisfies LlmModelInfo)),
    )
  }

  override resolveModel(
    _provider: string,
    model: string,
    _signal?: AbortSignal | undefined,
  ): Promise<LlmResolvedModelInfo> {
    const options = this.config.options()
    const entry = options.models.find(m => m.id === model)
    const contextWindow = entry?.contextWindow ?? options.defaultContextWindow
    const defaultMaxTokens = entry?.maxTokens ?? options.maxTokens
    return Promise.resolve({
      id: model,
      name: entry?.name ?? model,
      ...entry?.description !== undefined ? { description: entry.description } : {},
      context: { contextWindow },
      defaultMaxTokens,
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const connection = this.config.options()
    yield * this.streamWithConnection(options, connection)
  }

  private async * streamWithConnection(
    options: GenerateOptions,
    connection: VmlxConnectionOptions,
  ): AsyncIterable<StreamChunk> {
    const consumer = new AbortController()
    const upstream = options.signal === undefined
      ? consumer.signal
      : AbortSignal.any([options.signal, consumer.signal])
    using watchdog = idleWatchdog(upstream, connection.streamIdleTimeoutMs, STREAM_IDLE_TIMEOUT_CODE)
    const iterator = this.request(
      options,
      watchdog.signal,
      connection,
      () => { watchdog.pulse() },
    )[Symbol.asyncIterator]()
    let exhausted = false
    try {
      while (true) {
        const result = await watchdog.next(iterator)
        if (result.done) {
          exhausted = true
          return
        }
        yield result.value
      }
    } catch (error: unknown) {
      if (timeoutOf(watchdog.signal, STREAM_IDLE_TIMEOUT_CODE) !== undefined) {
        throw new LlmError(
          `vMLX stream idle timeout after ${connection.streamIdleTimeoutMs}ms`,
          'TIMEOUT',
          { cause: error },
        )
      }
      if (options.signal?.aborted) {
        throw new LlmError('vMLX request aborted by caller', 'ABORTED', { cause: error })
      }
      if (error instanceof LlmError) throw error
      throw new LlmError(`vMLX stream from ${connection.baseURL} failed`, 'TRANSPORT', { cause: error })
    } finally {
      consumer.abort('vMLX stream consumer stopped')
      if (!exhausted && iterator.return !== undefined) {
        try {
          await iterator.return()
        } catch (_abortedTransportTeardown) {
          // The consumer controller already owns termination.
        }
      }
    }
  }

  private async * request(
    options: GenerateOptions,
    signal: AbortSignal,
    connection: VmlxConnectionOptions,
    onActivity: () => void,
  ): AsyncIterable<StreamChunk> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'accept': 'text/event-stream',
      ...attributionHeaders(),
    }
    if (connection.apiKey !== undefined && connection.apiKey.length > 0) {
      headers['authorization'] = `Bearer ${connection.apiKey}`
    }

    const body = serializeRequest(options, {
      enableThinking: connection.enableThinking,
    })

    const url = `${connection.baseURL.replace(/\/$/, '')}/v1/chat/completions`
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      })
    } catch (error: unknown) {
      if (signal.aborted) {
        throw new LlmError('vMLX request aborted', 'ABORTED', { cause: error })
      }
      throw new LlmError(`vMLX connection to ${url} failed`, 'TRANSPORT', { cause: error })
    }

    if (!response.ok) {
      let errorMsg = `HTTP ${response.status}`
      try {
        const errBody = (await response.json()) as WireError
        if (errBody.error?.message) errorMsg = errBody.error.message
      } catch {
        // Non-JSON error body; keep the HTTP status message.
      }
      switch (response.status) {
        case 401:
        case 403:
          throw new LlmError(`vMLX auth failed: ${errorMsg}`, 'AUTH')
        case 429:
          throw new LlmError(`vMLX rate limit: ${errorMsg}`, 'RATE_LIMIT')
        case 400:
          throw new LlmError(`vMLX invalid request: ${errorMsg}`, 'INVALID_REQUEST')
        default:
          throw new LlmError(`vMLX server error (${response.status}): ${errorMsg}`, `HTTP_${response.status}`)
      }
    }

    if (response.body === null) {
      throw new LlmError('vMLX response has no body', 'MALFORMED_RESPONSE')
    }

    let hasContent = false
    for await (const chunk of translate(parseSse(response.body, onActivity))) {
      if (chunk.type === 'block-start') hasContent = true
      yield chunk
      if (chunk.type !== 'finish') onActivity()
    }

    if (!hasContent) {
      throw new LlmError('vMLX returned an empty response', EMPTY_RESPONSE_CODE)
    }
  }
}
