import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'

/** One scripted behavior for the next request the mock server receives. */
export type Behavior =
  | { kind: 'sse'; events: string[]; delayMs?: number }
  | { kind: 'http-error'; status: number; body: string; contentType?: string; headers?: Record<string, string> }
  /** Clean EOF before the [DONE] sentinel: a truncated SSE response. */
  | { kind: 'end-early'; events: string[] }
  /** Socket destroyed mid-stream: an abrupt transport close. */
  | { kind: 'close-early'; events: string[] }

export interface MockServer {
  url: string
  /** Bodies of received chat-completions requests, in order. */
  requests: unknown[]
  /** Header bags of received chat-completions requests, in order (parallel to `requests`). */
  headers: IncomingMessage['headers'][]
  /** Header bags of received `/models` listing requests. */
  modelsHeaders: IncomingMessage['headers'][]
  script: Behavior[]
  close(): Promise<void>
}

const servers: Server[] = []

/** Close every server opened since the last call; run from each spec's afterEach. */
export async function closeMockServers(): Promise<void> {
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))))
}

/** A minimal complete text generation, reused by request-shape assertions. */
export const textEvents = [
  '{"choices":[{"delta":{"role":"assistant","content":null,"reasoning_content":""}}]}',
  '{"choices":[{"delta":{"content":"hello"}}]}',
  '{"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
  '[DONE]',
]

/** A minimal complete thinking generation: reasoning deltas then visible text. */
export const thinkingEvents = [
  '{"choices":[{"delta":{"role":"assistant","reasoning_content":"Let me think"}}]}',
  '{"choices":[{"delta":{"reasoning_content":" step by step"}}]}',
  '{"choices":[{"delta":{"content":"Answer"}}]}',
  '{"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":10}}',
  '[DONE]',
]

/** A complete tool-call generation with raw-JSON argument fragments. */
export const toolCallEvents = [
  '{"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_weather","arguments":""}}]}}]}',
  '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"location\\":"}}]}}]}',
  '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Tokyo\\"}"}}]}}]}',
  '{"choices":[{"delta":{"content":""},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":4,"completion_tokens":9}}',
  '[DONE]',
]

/** Local chat-completions stand-in: replays scripted behaviors per request. */
export async function mockServer(
  script: Behavior[],
  options: { models?: unknown } = {},
): Promise<MockServer> {
  const requests: unknown[] = []
  const headers: IncomingMessage['headers'][] = []
  const modelsHeaders: IncomingMessage['headers'][] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      void (async () => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        const body = Buffer.concat(chunks)
        if (url.pathname === '/models' && request.method === 'GET') {
          modelsHeaders.push(request.headers)
          const payload = JSON.stringify(options.models ?? { data: [] })
          response.writeHead(200, { 'content-type': 'application/json' }).end(payload)
          return
        }
        if (url.pathname.endsWith('/chat/completions') && request.method === 'POST') {
          requests.push(JSON.parse(body.toString('utf8')))
          headers.push(request.headers)
          const behavior = script.shift()
          if (!behavior) {
            response.writeHead(500).end('mock script exhausted')
            return
          }
          if (behavior.kind === 'http-error') {
            response.writeHead(behavior.status, {
              'content-type': behavior.contentType ?? 'application/json',
              ...behavior.headers,
            })
            response.end(behavior.body)
            return
          }
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          const write = (index: number): void => {
            if (index >= behavior.events.length) {
              if (behavior.kind === 'sse' || behavior.kind === 'end-early') response.end()
              else response.destroy() // close-early: drop the socket mid-stream
              return
            }
            response.write(`data: ${behavior.events[index]}\n\n`)
            setTimeout(() => { write(index + 1) }, behavior.kind === 'sse' ? behavior.delayMs ?? 0 : 5)
          }
          write(0)
          return
        }
        response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"not found"}}')
      })().catch((error: unknown) => {
        response.writeHead(500, { 'content-type': 'text/plain' }).end(String(error))
      })
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    headers,
    modelsHeaders,
    script,
    close: () => new Promise(resolve => server.close(() => { resolve() })),
  }
}
