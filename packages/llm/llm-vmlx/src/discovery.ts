/**
 * Answering "which models can this vMLX server serve?" for the configuration
 * surface's "fetch available models" action by interrogating the server's
 * OpenAI-compatible `GET /v1/models` listing. Nothing here is stored: the
 * request carries a draft the user is still editing, and the reply is
 * candidate metadata the surface offers for adoption.
 *
 * vMLX currently lists each served chat model's id (plus the embedding model
 * when one is loaded) and commonly omits capacities, so the adapter's static
 * catalog still supplies `contextWindow`/`maxTokens` for known ids while this
 * listing supplies the authoritative served ids.
 *
 * @module dsh-llm-vmlx/discovery
 */

import { attributionHeaders, LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmDiscoveredModel, LlmModelDiscoveryOperation } from '@deepseek-ai/dsh-llm'
import type { WireModelInfo, WireModelsResponse } from './types.ts'

/** Endpoint replies larger than this are refused. */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/** A positive integer field of a listing entry, or `undefined` when absent or unusable. */
function capacity(...candidates: readonly unknown[]): number | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) return candidate
  }
  return undefined
}

/** A non-empty string field of a listing entry, or `undefined`. */
function label(...candidates: readonly unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return undefined
}

/**
 * Join the endpoint base with the listing path. The base is treated as a
 * prefix rather than a URL to resolve against, so a deployment path such as
 * `http://127.0.0.1:8000/v1` keeps its `/v1` segment.
 * @param baseURL - the draft's endpoint base.
 * @returns the `GET /models` URL for that base.
 */
export function listingUrl(baseURL: string): string {
  return `${baseURL.replace(/\/+$/, '')}/models`
}

/**
 * Read a reply body, refusing one that outgrows the ceiling. A declared length
 * is checked first so an honest server is turned away without transferring
 * anything; the accumulated total is what actually enforces the bound.
 * @param response - the listing response.
 * @param url - the listing URL, for diagnostics.
 * @returns the decoded reply body.
 */
async function readBounded(response: Response, url: string): Promise<string> {
  const oversized = (): LlmError =>
    new LlmError(`${url} answered with more than ${MAX_RESPONSE_BYTES} bytes`, 'DISCOVERY_FAILED')
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel()
    throw oversized()
  }
  /* v8 ignore next -- fetch always exposes a body stream on a 2xx Response; the null guard is defensive. */
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) throw oversized()
      chunks.push(value)
    }
  } finally {
    /* v8 ignore next 4 -- cancel() after a completed or abandoned read settles without rejecting; unobserved best-effort cleanup. */
    await reader.cancel().catch(() => {
      // Cancel after a drained read, or after this function walked away from
      // an oversized one, is cleanup; the reply is already decided either way.
    })
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(body)
}

/**
 * Read one OpenAI-compatible listing reply. Entries without a usable id are
 * skipped rather than failing the whole interrogation: a single malformed row
 * should not deny the user the rest of a working server's catalog.
 * @param body - the parsed listing reply.
 * @returns the discovered models in endpoint order.
 */
export function readListing(body: unknown): LlmDiscoveredModel[] {
  const data = (body as WireModelsResponse | null)?.data
  if (!Array.isArray(data)) {
    throw new LlmError(
      'the endpoint\'s model listing has no "data" array; enter this server\'s models by hand',
      'DISCOVERY_FAILED',
    )
  }
  const models: LlmDiscoveredModel[] = []
  for (const raw of data) {
    const entry = raw as WireModelInfo | null
    const id = label(entry?.id)
    if (id === undefined) continue
    const name = label(entry?.name, entry?.display_name)
    const contextWindow = capacity(entry?.context_window, entry?.context_length)
    const maxTokens = capacity(entry?.max_output_tokens, entry?.max_tokens)
    models.push({
      id,
      ...name === undefined ? {} : { name },
      ...contextWindow === undefined ? {} : { contextWindow },
      ...maxTokens === undefined ? {} : { maxTokens },
    })
  }
  return models
}

/**
 * Interrogate one draft vMLX endpoint for the models it advertises.
 * @param request - the endpoint draft; vMLX always speaks the OpenAI listing, so no protocol field is consulted.
 * @param storedApiKey - the credential the named route already stored, asked for only when the draft carries none.
 * @returns the advertised models in endpoint order.
 * @throws LlmError when the endpoint refuses or fails the request or the reply is not a model listing.
 */
export async function discoverModels(
  request: LlmModelDiscoveryOperation,
  storedApiKey?: () => Promise<string | undefined>,
): Promise<readonly LlmDiscoveredModel[]> {
  if (request.baseURL === undefined || request.baseURL.length === 0) {
    throw new LlmError(
      `vMLX model discovery needs a baseURL; set it to the server's OpenAI surface, e.g. http://127.0.0.1:8000/v1`,
      'DISCOVERY_FAILED',
    )
  }
  const url = listingUrl(request.baseURL)
  // A key typed into the form wins: it is the one the user is testing, and it
  // may be the replacement for exactly the stored key that is failing. A probe
  // carrying no key stays unauthenticated, which is how an unsecured vMLX
  // server is meant to be asked.
  const apiKey = request.apiKey ?? await storedApiKey?.()
  let response: Response
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...apiKey === undefined || apiKey.length === 0 ? {} : { authorization: `Bearer ${apiKey}` },
        ...attributionHeaders(),
      },
      ...request.signal === undefined ? {} : { signal: request.signal },
    })
  } catch (error: unknown) {
    if (request.signal?.aborted) {
      throw new LlmError('model discovery aborted by caller', 'ABORTED', { cause: error })
    }
    throw new LlmError(`could not reach ${url}`, 'DISCOVERY_FAILED', { cause: error })
  }
  if (!response.ok) {
    throw new LlmError(
      `vMLX model discovery failed (HTTP ${response.status}); start vmlx-engine serve and check the baseURL`,
      'DISCOVERY_FAILED',
    )
  }
  const body = await readBounded(response, url)
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new LlmError('vMLX model discovery answered with malformed JSON', 'DISCOVERY_FAILED')
  }
  return readListing(parsed)
}
