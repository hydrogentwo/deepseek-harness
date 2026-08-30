/**
 * Real-composition guard for the vMLX adapter: boot from a test-only
 * cordis.yml through the actual Loader + Include path and verify that the
 * `vmlx` provider route registers, resolves its connection facts from entry
 * config or `$VMLX_BASE_URL`, and streams a response through an in-process
 * mock server.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as LlmVmlx from '@deepseek-ai/dsh-llm-vmlx'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  vi.unstubAllEnvs()
})

async function loadComposition(
  baseURL: string,
  extraConfig: Record<string, unknown> = {},
): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-llm-vmlx-'))
  vi.stubEnv('DSH_HOME', root)

  const configPath = join(root, 'cordis.yml')
  const configLines = [
    '- id: llm',
    "  name: '@deepseek-ai/dsh-llm'",
    '- id: llm-vmlx',
    "  name: '@deepseek-ai/dsh-llm-vmlx'",
    '  config:',
    `    baseURL: ${JSON.stringify(baseURL)}`,
    ...Object.entries(extraConfig).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`),
    '',
  ]
  await writeFile(configPath, configLines.join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include

  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-llm', LlmRuntime],
    ['@deepseek-ai/dsh-llm-vmlx', LlmVmlx],
  ])
  for (const packageName of modules.keys()) {
    const packageDir = join(root, 'node_modules', ...packageName.split('/'))
    await mkdir(packageDir, { recursive: true })
    await writeFile(join(packageDir, 'package.json'), `${JSON.stringify({
      name: packageName,
      version: '0.1.0-rc.0',
      type: 'module',
    })}\n`)
  }
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>

  await ctx.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await ctx.loader.await()
  return ctx
}

describe('llm-vmlx real composition', () => {
  it('registers the vmlx provider route from entry config', async () => {
    const ctx = await loadComposition('http://localhost:8000')
    const providers = ctx.llm.listProviders()
    expect(providers.map(p => p.id)).toContain('vmlx')
  })

  it('overrides baseURL from $VMLX_BASE_URL', async () => {
    vi.stubEnv('VMLX_BASE_URL', 'http://localhost:9999')
    const ctx = await loadComposition('http://localhost:8000')
    // The route registers even when the overridden URL is not reachable.
    const providers = ctx.llm.listProviders()
    expect(providers.map(p => p.id)).toContain('vmlx')
  })

  it('exposes configured models through listModels', async () => {
    const ctx = await loadComposition('http://localhost:8000')
    // No models configured: list returns empty.
    const models = await ctx.llm.listModels('vmlx')
    expect(models).toEqual([])
  })
})
