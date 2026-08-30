/**
 * Register a {@link VmlxAdapter} for the `vmlx` provider route on `ctx.llm`,
 * connecting DeepSeek Harness to a locally running vMLX inference server.
 *
 * vMLX (https://github.com/jjang-ai/vmlx) is a high-performance MLX-based
 * inference server for Apple Silicon that exposes an OpenAI-compatible API.
 * This plugin mounts a single `vmlx` route pointing at your local vMLX server
 * and re-reads connection facts on every request, so editing the user settings
 * document changes the next request without a restart.
 *
 * ```yaml
 * - name: '@deepseek-ai/dsh-llm-vmlx'
 *   config:
 *     baseURL: http://localhost:8000   # vMLX default port
 *     enableThinking: false            # set true for reasoning models
 *     models:
 *       - id: mlx-community/Qwen3-8B-4bit
 *         name: Qwen3 8B (4-bit)
 *         contextWindow: 32768
 *       - id: JANGQ-AI/DeepSeek-V3-0324-JANG_4M
 *         name: DeepSeek V3 JANG 4M
 *         contextWindow: 131072
 * ```
 *
 * @module @deepseek-ai/dsh-llm-vmlx
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { deepEqualJson, installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import { resolveRetryPolicy, RetryPolicySchema } from '@deepseek-ai/dsh-llm'
import type { RetryPolicyConfig } from '@deepseek-ai/dsh-llm'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { VmlxAdapter } from './adapter.ts'
import type { VmlxCatalogModel, VmlxConnectionOptions } from './adapter.ts'

export { VmlxAdapter } from './adapter.ts'
export type { VmlxAdapterOptions, VmlxCatalogModel, VmlxConnectionOptions } from './adapter.ts'

/** Default maximum idle interval while an adapter stream read is outstanding, in ms. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000

/** Default per-request output cap used when neither the model entry nor the request overrides it. */
export const DEFAULT_MAX_TOKENS = 32_768

/** Context capacity assumed for a model not in the configured catalog. */
export const DEFAULT_CONTEXT_WINDOW = 131_072

/** Cordis plugin name. */
export const name = 'llm-vmlx'

/** Cordis injected services. */
export const inject = ['llm']

const NS = settingsNamespace('llm-vmlx')

/** Schema for one advisory catalog model. */
const CatalogModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  contextWindow: z.number().optional(),
  maxTokens: z.number().optional(),
})

/** Plugin configuration schema. */
export const Config = z.object({
  /**
   * vMLX server base URL. The plugin appends `/v1/chat/completions`.
   * Defaults to `$VMLX_BASE_URL` then `http://localhost:8000`.
   */
  baseURL: z.string().default('http://localhost:8000'),
  /**
   * Optional API key. vMLX local servers accept requests without auth;
   * set this only when vMLX is behind a reverse proxy that requires one.
   * Resolved from `$VMLX_API_KEY` when set.
   */
  apiKeyEnv: z.string().optional(),
  /**
   * Send `enable_thinking: true` on every request. Enable for reasoning
   * models (QwQ, DeepSeek-R1, etc.); leave off for chat models.
   */
  enableThinking: z.boolean().default(false),
  /** Default per-request output cap; explicit request values win. */
  maxTokens: z.number().default(DEFAULT_MAX_TOKENS),
  /** Context capacity fallback for uncatalogued models. */
  defaultContextWindow: z.number().default(DEFAULT_CONTEXT_WINDOW),
  /** Advisory model catalog shown in discovery surfaces. */
  models: z.array(CatalogModelSchema).default([]),
  /**
   * Maximum idle interval while one stream read is outstanding, in ms.
   * Raise for slow local hardware; lower to detect stalls faster.
   */
  streamIdleTimeoutMs: z
    .number()
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  /** Provider retry policy. */
  retryPolicy: RetryPolicySchema.optional(),
}).i18n({})

/** Inferred TypeScript type for plugin configuration. */
export type Config = typeof Config.Type

/** The provider route name this plugin registers. */
export const VMLX_PROVIDER_ROUTE = 'vmlx'

/** Register a vMLX adapter for the `vmlx` provider route. */
export function apply(ctx: Context, config: Config): void {
  let current: () => Config = () => config

  /**
   * Resolve validated connection facts from the current configuration
   * snapshot. Facts are re-read per operation, so a configuration change
   * reaches the next request without re-registration.
   */
  const resolveOptions = (): VmlxConnectionOptions => {
    const cfg = current()
    const env = launchEnvironmentOf(ctx)
    const baseURL = env.get('VMLX_BASE_URL')?.value ?? cfg.baseURL
    const rawApiKey = cfg.apiKeyEnv !== undefined
      ? (env.get(cfg.apiKeyEnv)?.value ?? undefined)
      : (env.get('VMLX_API_KEY')?.value ?? undefined)
    const apiKey = rawApiKey !== undefined && rawApiKey.length > 0 ? rawApiKey : undefined

    const retryPolicy = resolveRetryPolicy(cfg.retryPolicy as RetryPolicyConfig | undefined, 'llm-vmlx.retryPolicy')

    return {
      baseURL,
      apiKey,
      enableThinking: cfg.enableThinking,
      maxTokens: cfg.maxTokens,
      defaultContextWindow: cfg.defaultContextWindow,
      models: cfg.models as readonly VmlxCatalogModel[],
      streamIdleTimeoutMs: cfg.streamIdleTimeoutMs,
      retryPolicy,
    }
  }

  const adapter = new VmlxAdapter({ options: resolveOptions })

  // Registration facts the registry captures: only the retry policy. A change
  // to it re-registers the adapter (no-op if unchanged).
  let registration = ctx.llm.registerAdapter([VMLX_PROVIDER_ROUTE], adapter)
  let registeredRetryPolicy: unknown = config.retryPolicy

  installSettingsSection(ctx, NS, Config, config, {
    setSource: (source: () => Config) => {
      current = source
    },
    onChange: () => {
      const newPolicy = current().retryPolicy
      if (!deepEqualJson(newPolicy, registeredRetryPolicy)) {
        try {
          registration.replace([VMLX_PROVIDER_ROUTE])
          registeredRetryPolicy = newPolicy
        } catch (error) {
          ctx.logger.error('llm-vmlx: keeping previous registration after a refused retry-policy update')
          ctx.logger.error(error)
        }
      }
    },
  })
}
