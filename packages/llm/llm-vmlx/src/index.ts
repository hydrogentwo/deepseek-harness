/**
 * Register a {@link VmlxAdapter} for the `vmlx` provider route on `ctx.llm`,
 * with connection facts resolved per request instead of frozen at load: the
 * plugin layers its `cordis.yml` entry config under the optional `llm-vmlx`
 * user-settings section (`ctx.settings`) and resolves the optional API key
 * through the credential seam (`ctx.credentials`), so a changed base URL,
 * catalog, thinking policy, or key reaches the very next request without
 * restarting anything, while an in-flight stream keeps the facts it started
 * with. The one registration-captured fact — the retry policy — re-registers
 * the route in place when it changes.
 *
 * @module @deepseek-ai/dsh-llm-vmlx
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { assertUsableApiKey, LlmError, resolveRetryPolicy, RetryPolicySchema } from '@deepseek-ai/dsh-llm'
import type { RetryPolicyConfig } from '@deepseek-ai/dsh-llm'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf, type LaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { deepEqualJson, installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  VmlxAdapter,
} from './adapter.ts'
import type { VmlxCatalogModel, VmlxConnectionOptions } from './adapter.ts'
import { discoverModels } from './discovery.ts'
import type { RequestDefaults } from './serialize.ts'

export {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  VmlxAdapter,
} from './adapter.ts'
export type { VmlxAdapterOptions, VmlxCatalogModel, VmlxConnectionOptions } from './adapter.ts'
export type { RequestDefaults } from './serialize.ts'
export { listingUrl, readListing } from './discovery.ts'
export { httpErrorCode } from './adapter.ts'
export type * from './types.ts'

export const name = 'llm-vmlx'
export const inject = ['llm']

const NS = settingsNamespace('llm-vmlx')
/** The single provider route this plugin owns. */
const PROVIDER = 'vmlx'

/** Environment variable naming this provider's endpoint, honored only from trusted layers. */
const BASE_URL_ENV = 'VMLX_BASE_URL'

/**
 * Default endpoint base. vMLX's CLI serves the OpenAI-compatible surface on
 * port 8000 (`vmlx-engine serve`); the desktop app gateway defaults to 8080.
 */
export const DEFAULT_BASE_URL = 'http://127.0.0.1:8000/v1'

const DEFAULT_MODELS: VmlxCatalogModel[] = [
  {
    id: 'local',
    name: 'Local model',
    description: 'The model currently loaded by the vMLX server (vmlx-engine serve <model>).',
  },
]

/**
 * Plugin config, validated by the same-named schemastery schema and doubling
 * as the `llm-vmlx` settings-section shape. Every field is optional in yml: a
 * missing API key leaves the request unauthenticated (vMLX serves without one
 * unless started with `--api-key`), omitted thinking uses the model
 * template's default, and the endpoint defaults to a local server on port
 * 8000.
 */
export interface Config {
  /** Optional credential reference (environment-variable name) resolved per request; unset sends no Authorization header. */
  apiKeyEnv?: string
  /** Endpoint base including the `/v1` prefix; falls back to $VMLX_BASE_URL from a trusted environment layer, then `http://127.0.0.1:8000/v1`. */
  baseURL?: string
  /** Deployment thinking policy; `disabled` limits every conversation request to `off`. */
  thinking?: 'enabled' | 'disabled'
  /** Default thinking effort; `off` disables thinking per request. */
  reasoningEffort?: 'off' | 'low' | 'high' | 'max'
  /** Default per-request output cap (default 4,096, matching the vMLX server fallback); a model's own cap and explicit request values win. */
  maxTokens?: number
  /** Positive context capacity used when the selected model has no exact value (default 8,192). */
  defaultContextWindow?: number
  /** Advisory models shown by discovery consumers; defaults to the `local` id vMLX serves out of the box. */
  models?: VmlxCatalogModel[]
  /** Maximum provider idle time while one stream read is outstanding (default five minutes). */
  streamIdleTimeoutMs?: number
  /** Provider-owned model-request retry policy; omission uses normal mode with five retries. */
  retryPolicy?: RetryPolicyConfig
}

const catalogModel: z<VmlxCatalogModel> = z.object({
  id: z.string().required(),
  name: z.string(),
  description: z.string(),
  contextWindow: z.number().step(1).min(1),
  maxTokens: z.number().step(1).min(1),
})

export const Config: z<Config> = z.object({
  apiKeyEnv: z.string().role('credential-ref'),
  baseURL: z.string(),
  thinking: z.union(['enabled', 'disabled']),
  reasoningEffort: z.union(['off', 'low', 'high', 'max']),
  maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_TOKENS),
  defaultContextWindow: z.number().step(1).min(1).default(DEFAULT_CONTEXT_WINDOW),
  models: z.array(catalogModel).default(DEFAULT_MODELS),
  streamIdleTimeoutMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  retryPolicy: RetryPolicySchema,
})

/** Resolve, validate, and detach the advisory model catalog. */
function resolveModels(models: readonly VmlxCatalogModel[] | undefined): VmlxCatalogModel[] {
  const seen = new Set<string>()
  return (models ?? DEFAULT_MODELS).map((model) => {
    if (model.id.length === 0) throw new Error('llm-vmlx: catalog model ids must be non-empty')
    if (model.name !== undefined && model.name.length === 0) {
      throw new Error(`llm-vmlx: catalog model "${model.id}" has an empty name`)
    }
    if (model.contextWindow !== undefined
      && (!Number.isInteger(model.contextWindow) || model.contextWindow <= 0)) {
      throw new Error(
        `llm-vmlx: catalog model "${model.id}" contextWindow must be a positive integer`,
      )
    }
    if (model.maxTokens !== undefined
      && (!Number.isInteger(model.maxTokens) || model.maxTokens <= 0)) {
      throw new Error(
        `llm-vmlx: catalog model "${model.id}" maxTokens must be a positive integer`,
      )
    }
    if (seen.has(model.id)) throw new Error(`llm-vmlx: duplicate catalog model "${model.id}"`)
    seen.add(model.id)
    return {
      id: model.id,
      ...model.name === undefined ? {} : { name: model.name },
      ...model.description === undefined ? {} : { description: model.description },
      ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
      ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
    }
  })
}

/**
 * The one explicit resolve step from raw config to validated connection
 * facts. Programmatic construction may bypass Schemastery normalization, so
 * every default and bound is re-judged here — for the composition entry at
 * load (fail loud) and for each settings snapshot at its first use.
 * @param config - raw plugin config or resolved settings snapshot.
 * @param environment - this run's environment layers, or `undefined` outside
 * the product CLI. Every layer may supply an endpoint, so a checkout can
 * point its own agent at the local vMLX server that checkout is meant to use.
 * @returns validated connection facts plus the optional credential reference.
 */
export function resolveAdapterOptions(config: Config, environment?: LaunchEnvironmentSnapshot): VmlxConnectionOptions {
  if (config.thinking === 'disabled'
    && config.reasoningEffort !== undefined
    && config.reasoningEffort !== 'off') {
    throw new Error('llm-vmlx: only reasoningEffort "off" can be configured when thinking is disabled')
  }
  if (config.defaultContextWindow !== undefined
    && (!Number.isInteger(config.defaultContextWindow) || config.defaultContextWindow <= 0)) {
    throw new Error('llm-vmlx: defaultContextWindow must be a positive integer')
  }
  if (config.maxTokens !== undefined
    && (!Number.isSafeInteger(config.maxTokens) || config.maxTokens <= 0)) {
    throw new Error('llm-vmlx: maxTokens must be a positive safe integer')
  }
  const streamIdleTimeoutMs = config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
  if (!Number.isFinite(streamIdleTimeoutMs)
    || streamIdleTimeoutMs <= 0
    || streamIdleTimeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `llm-vmlx: streamIdleTimeoutMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  const apiKeyEnv = config.apiKeyEnv
  if (apiKeyEnv !== undefined && apiKeyEnv.length === 0) {
    throw new Error('llm-vmlx: apiKeyEnv must be a non-empty environment-variable name when set')
  }
  return {
    apiKeyEnv: apiKeyEnv === undefined ? undefined : credentialRef(apiKeyEnv),
    baseURL: config.baseURL
      ?? environment?.get(BASE_URL_ENV)?.value
      ?? DEFAULT_BASE_URL,
    defaults: {
      thinking: config.thinking,
      reasoningEffort: config.reasoningEffort,
    } satisfies RequestDefaults,
    maxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
    defaultContextWindow: config.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW,
    models: resolveModels(config.models),
    streamIdleTimeoutMs,
    retryPolicy: resolveRetryPolicy(config.retryPolicy, 'llm-vmlx: retryPolicy'),
  }
}

export function apply(ctx: Context, config: Config): void {
  let current: () => Config = () => config
  let lastRaw: Config | undefined
  let lastGood: VmlxConnectionOptions | undefined
  const options = (): VmlxConnectionOptions => {
    const raw = current()
    if (raw === lastRaw && lastGood !== undefined) return lastGood
    try {
      const next = resolveAdapterOptions(raw, launchEnvironmentOf(ctx))
      lastRaw = raw
      lastGood = next
      return next
    } catch (error) {
      // Static composition resolves before anything registers, so this branch
      // only sees a live settings snapshot failing a beyond-schema bound:
      // keep serving the last good facts and say so once per bad snapshot.
      if (lastGood === undefined) throw error
      lastRaw = raw
      ctx.logger.error('llm-vmlx: keeping the last good configuration after an invalid settings section')
      ctx.logger.error(error)
      return lastGood
    }
  }
  options()

  const resolveApiKey = async (connection: VmlxConnectionOptions): Promise<string | undefined> => {
    // Every credential fact comes from the caller's snapshot, so a rejected
    // settings generation cannot leak its key onto the previous endpoint.
    const ref = connection.apiKeyEnv
    if (ref === undefined) {
      // vMLX serves unauthenticated by default; an unsecured server is the
      // normal local deployment, not a misconfiguration.
      return undefined
    }
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      const hit = await credentials.resolve(ref)
      if (hit !== undefined) return assertUsableApiKey(hit.value, 'llm-vmlx', ref)
    } else {
      // Without the seam there is no managed store to rank against, so the
      // environment is the whole credential plane.
      const ambient = launchEnvironmentOf(ctx).get(ref)
      if (ambient !== undefined && ambient.value.length > 0) {
        return assertUsableApiKey(ambient.value, 'llm-vmlx', ref)
      }
    }
    throw new LlmError(
      `llm-vmlx: no API key for provider route "${PROVIDER}"; store ${ref} through the credentials`
      + ` service (the web Models page writes it), or export ${ref} in the launching environment,`
      + ' or remove apiKeyEnv to reach an unsecured local server',
      'MISSING_CREDENTIAL',
    )
  }

  const adapter = new VmlxAdapter({
    options,
    resolveApiKey,
  })
  ctx.llm.registerConfigurableProviders([
    { provider: PROVIDER, displayName: 'vMLX', settingsNs: NS, settingsPath: [] },
  ])
  // Route effects bind to this apply fiber via the stable `ctx` reference,
  // even when a swap runs inside the scoped settings callback below.
  const registration = ctx.llm.registerAdapter([PROVIDER], adapter)
  let registeredPolicy = options().retryPolicy
  const ensureRegistrationFacts = (): void => {
    const policy = options().retryPolicy
    if (deepEqualJson(policy, registeredPolicy)) return
    // The registry captures the retry policy at registration, so it is the one
    // fact per-request resolution cannot refresh. `replace` re-reads it in one
    // synchronous registry section: disposing and re-registering instead would
    // publish an empty route set between the two, and an observer that reacted
    // to it would see this provider disappear and come back.
    registration.replace([PROVIDER])
    registeredPolicy = policy
  }

  // Interrogating an endpoint is a configuration-time action over a draft, so
  // it is offered for the whole namespace rather than per route: the provider
  // a surface is adding does not exist yet. The draft is the whole request
  // except the credential: a configuration surface edits a redacted descriptor
  // and never holds a stored secret, so an already-configured route supplies
  // its own here rather than being interrogated unauthenticated.
  const storedApiKey = async (provider: string | undefined): Promise<string | undefined> => {
    if (provider === undefined) return undefined
    const connection = options()
    if (provider !== PROVIDER) return undefined
    try {
      return await resolveApiKey(connection)
    } catch {
      // A route with a broken stored credential still deserves a listing
      // answer; the draft's own key, when the user types one, wins anyway.
      return undefined
    }
  }
  ctx.llm.registerModelDiscovery(NS, (request, signal) => discoverModels(
    { ...request, ...signal === undefined ? {} : { signal } },
    () => storedApiKey(request.provider),
  ))

  installSettingsSection(ctx, NS, Config, config, {
    setSource: (source) => {
      current = source
    },
    onChange: () => {
      // Named here rather than left to the settings watcher: a snapshot that
      // fails a beyond-schema bound is refused by `resolveAdapterOptions` and
      // logged by `options()`; only the retry-policy change needs the
      // registry swap, so keep the previous routes serving on any refusal.
      try {
        ensureRegistrationFacts()
      } catch (error) {
        ctx.logger.error('llm-vmlx: keeping the previously registered routes after a refused update')
        ctx.logger.error(error)
      }
    },
  })
}
