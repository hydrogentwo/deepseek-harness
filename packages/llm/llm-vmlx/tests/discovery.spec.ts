import { afterEach, describe, expect, it } from 'vitest'
import { discoverModels, listingUrl, readListing } from '../src/discovery.ts'
import { closeMockServers, mockServer } from './mock-server.ts'

afterEach(async () => {
  await closeMockServers()
})

describe('listingUrl', () => {
  it('appends /models to the base, keeping deployment path segments', () => {
    expect(listingUrl('http://127.0.0.1:8000/v1')).toBe('http://127.0.0.1:8000/v1/models')
    expect(listingUrl('http://127.0.0.1:8080/v1/')).toBe('http://127.0.0.1:8080/v1/models')
    expect(listingUrl('http://gateway.example/openai/v1')).toBe('http://gateway.example/openai/v1/models')
  })
})

describe('readListing', () => {
  it('reads ids and optional gateway capacity fields', () => {
    expect(readListing({
      data: [
        { id: 'local' },
        { id: 'mlx-community/Llama-3.2-3B-Instruct-4bit', name: 'Llama 3.2 3B', context_window: 8192 },
        { id: 'embed', max_output_tokens: 1024 },
      ],
    })).toEqual([
      { id: 'local' },
      { id: 'mlx-community/Llama-3.2-3B-Instruct-4bit', name: 'Llama 3.2 3B', contextWindow: 8192 },
      { id: 'embed', maxTokens: 1024 },
    ])
  })

  it('skips entries without a usable id', () => {
    expect(readListing({ data: [{}, { id: 42 }, { id: '' }] })).toEqual([])
  })

  it('refuses a listing without a data array', () => {
    try {
      readListing({ models: [] })
      expect.unreachable('readListing should refuse a data-less listing')
    } catch (error) {
      expect((error as { code: string }).code).toBe('DISCOVERY_FAILED')
    }
  })
})

describe('discoverModels', () => {
  it('interrogates the server listing', async () => {
    const server = await mockServer([], {
      models: { data: [{ id: 'local' }, { id: 'embedding' }] },
    })
    const models = await discoverModels({ baseURL: server.url })
    expect(models).toEqual([{ id: 'local' }, { id: 'embedding' }])
  })

  it('sends the draft credential when one is supplied', async () => {
    const server = await mockServer([], { models: { data: [{ id: 'local' }] } })
    await discoverModels({ baseURL: server.url, apiKey: 'draft-key' })
    expect(server.modelsHeaders[0]?.authorization).toBe('Bearer draft-key')
  })

  it('stays unauthenticated when the draft and route carry no key', async () => {
    const server = await mockServer([], { models: { data: [{ id: 'local' }] } })
    await discoverModels({ baseURL: server.url })
    expect(server.modelsHeaders[0]?.authorization).toBeUndefined()
    expect(String(server.modelsHeaders[0]?.['user-agent'])).toContain('deepseek-harness/')
  })

  it('fails loudly for an unreachable server', async () => {
    await expect(discoverModels({ baseURL: 'http://127.0.0.1:1/v1' }))
      .rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
  })

  it('fails loudly for a non-2xx listing', async () => {
    const server = await mockServer([], { models: { data: [] } })
    // Point discovery at the chat-completions path: the mock answers 404 there.
    await expect(discoverModels({ baseURL: `${server.url}/chat/completions` }))
      .rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
  })

  it('refuses a missing baseURL', async () => {
    await expect(discoverModels({} as never)).rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
  })

  it('maps caller aborts to ABORTED', async () => {
    const server = await mockServer([], { models: { data: [] } })
    const controller = new AbortController()
    const pending = discoverModels({ baseURL: server.url, signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' })
  })
})
