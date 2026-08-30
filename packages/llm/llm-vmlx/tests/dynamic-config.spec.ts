/**
 * Dynamic configuration for the vMLX route: a settings snapshot changes the
 * next request's base URL, catalog, thinking defaults, and retry policy
 * without restarting anything; a credential stored through the credentials
 * seam (the path the web Models page writes through) reaches the next request
 * as a bearer token; an invalid snapshot keeps the last good facts serving.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import { FileSettingsProvider } from '@deepseek-ai/dsh-settings-file'
import * as LlmVmlx from '@deepseek-ai/dsh-llm-vmlx'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

const NS = settingsNamespace('llm-vmlx')
const KEY_REF = credentialRef('VMLX_API_KEY')

let dir: string | undefined

afterEach(async () => {
  vi.unstubAllEnvs()
  if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  dir = undefined
  await closeMockServers()
})

/**
 * Real dynamic composition: llm + settings-file + credentials-local +
 * llm-vmlx, exactly the seam composition a shipped profile would mount.
 */
async function boot(config: object): Promise<{ ctx: Context; settingsFiber: { dispose(): Promise<void> } }> {
  dir = await mkdtemp(join(tmpdir(), 'dsh-llm-vmlx-dynamic-'))
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  const settingsFiber = ctx.plugin(FileSettingsProvider, { path: join(dir, 'settings.yaml'), watch: false })
  await settingsFiber
  await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
  await ctx.plugin(LlmVmlx, config)
  return { ctx, settingsFiber }
}

function user(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'plugin', plugin: 'test' },
  })
}

describe('dynamic configuration', () => {
  it('routes the next request with the freshly resolved base URL and credential', async () => {
    const serverA = await mockServer([{ kind: 'sse', events: textEvents }])
    const serverB = await mockServer([{ kind: 'sse', events: textEvents }])
    const { ctx } = await boot({ baseURL: serverA.url, apiKeyEnv: 'VMLX_API_KEY' })
    await ctx.credentials.set(KEY_REF, 'first-key')

    await assemble(ctx, { model: 'local', messages: [user('one')] })
    expect(serverA.headers[0]?.authorization).toBe('Bearer first-key')

    await ctx.settings.update(NS, { baseURL: serverB.url })
    await ctx.credentials.set(KEY_REF, 'second-key')

    await assemble(ctx, { model: 'local', messages: [user('two')] })
    expect(serverB.headers[0]?.authorization).toBe('Bearer second-key')
    expect(serverA.requests).toHaveLength(1)
    expect(serverB.requests).toHaveLength(1)
  })

  it('advertises a live settings catalog without re-registration', async () => {
    const { ctx } = await boot({ baseURL: 'http://127.0.0.1:1' })
    await ctx.settings.update(NS, {
      models: [{ id: 'settings-model', name: 'From Settings', contextWindow: 32_768, maxTokens: 2048 }],
    })
    await expect(ctx.llm.resolveModelInfo('vmlx', 'settings-model')).resolves.toMatchObject({
      id: 'settings-model',
      name: 'From Settings',
      context: { contextWindow: 32_768 },
      defaultMaxTokens: 2048,
    })
    await expect(ctx.llm.listModels('vmlx')).resolves.toMatchObject([
      { id: 'settings-model' },
    ])
  })

  it('re-registers the route when the settings retry policy changes', async () => {
    const { ctx } = await boot({ baseURL: 'http://127.0.0.1:1', retryPolicy: { mode: 'normal', maxRetries: 1 } })
    expect(ctx.llm.providerRetryPolicy('vmlx')).toMatchObject({ mode: 'normal', maxRetries: 1 })
    await ctx.settings.update(NS, { retryPolicy: { mode: 'normal', maxRetries: 7 } })
    expect(ctx.llm.providerRetryPolicy('vmlx')).toMatchObject({ mode: 'normal', maxRetries: 7 })
  })

  it('keeps the last good options when a settings snapshot fails beyond-schema validation', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const { ctx } = await boot({ baseURL: server.url })
    await assemble(ctx, { model: 'local', messages: [user('before')] })
    expect(server.requests).toHaveLength(1)

    await ctx.settings.update(NS, { models: [{ id: 'dup' }, { id: 'dup' }] })
    await assemble(ctx, { model: 'local', messages: [user('after-refused')] })
    expect(server.requests).toHaveLength(2)

    await ctx.settings.update(NS, { models: [{ id: 'recovered' }] })
    await expect(ctx.llm.resolveModelInfo('vmlx', 'recovered')).resolves.toMatchObject({ id: 'recovered' })
  })

  it('rejects a stored credential no header can carry, never echoing it', async () => {
    const secret = 'line 1\nline 2'
    const { ctx } = await boot({ baseURL: 'http://127.0.0.1:1', apiKeyEnv: 'VMLX_API_KEY' })
    await ctx.credentials.set(KEY_REF, secret)
    const result = await assemble(ctx, { model: 'local', messages: [user('hi')] })
    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'INVALID_CREDENTIAL' } })
    expect(JSON.stringify(result.finish)).not.toContain('line 1')
  })

  it('falls back to the composition entry when settings detach', async () => {
    const serverA = await mockServer([{ kind: 'sse', events: textEvents }])
    const serverB = await mockServer([{ kind: 'sse', events: textEvents }])
    const { ctx, settingsFiber } = await boot({ baseURL: serverA.url })
    await assemble(ctx, { model: 'local', messages: [user('one')] })
    expect(serverA.requests).toHaveLength(1)

    await ctx.settings.update(NS, { baseURL: serverB.url })
    await assemble(ctx, { model: 'local', messages: [user('two')] })
    expect(serverB.requests).toHaveLength(1)

    await settingsFiber.dispose()
    await assemble(ctx, { model: 'local', messages: [user('three')] })
    expect(serverA.requests).toHaveLength(2)
    expect(serverB.requests).toHaveLength(1)
  })

  it('serves model discovery for the namespace against a live server', async () => {
    const server = await mockServer([], { models: { data: [{ id: 'local' }] } })
    const { ctx } = await boot({ baseURL: server.url })
    await expect(ctx.llm.discoverModels(NS, { baseURL: server.url })).resolves.toEqual([
      { id: 'local' },
    ])
  })

  it('boots with an unauthenticated connection when no credential is configured', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const { ctx } = await boot({ baseURL: server.url })
    const result = await assemble(ctx, { model: 'local', messages: [user('hi')] })
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(server.headers[0]?.authorization).toBeUndefined()
  })

  it('resolves the key from the environment when the seam is absent', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    vi.stubEnv('VMLX_API_KEY', 'env-key')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmVmlx, { baseURL: server.url, apiKeyEnv: 'VMLX_API_KEY' })
    await assemble(ctx, { model: 'local', messages: [user('hi')] })
    expect(server.headers[0]?.authorization).toBe('Bearer env-key')
  })
})
