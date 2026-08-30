import { describe, expect, it } from 'vitest'
import { parseSse, DONE } from '../src/sse.ts'

async function collect(stream: ReadableStream<BufferSource>): Promise<string[]> {
  const values: string[] = []
  for await (const value of parseSse(stream)) values.push(value)
  return values
}

function streamOf(text: string): ReadableStream<BufferSource> {
  return new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
}

describe('parseSse', () => {
  it('yields data payloads and the [DONE] sentinel', async () => {
    const values = await collect(streamOf('data: one\n\ndata: two\n\ndata: [DONE]\n\n'))
    expect(values).toEqual(['one', 'two', DONE])
  })

  it('handles CRLF endings', async () => {
    const values = await collect(streamOf('data: abc\r\n\r\ndata: [DONE]\r\n\r\n'))
    expect(values).toEqual(['abc', DONE])
  })

  it('joins multiple data fields of one event', async () => {
    const values = await collect(streamOf('data: a\ndata: b\n\ndata: [DONE]\n\n'))
    expect(values).toEqual(['a\nb', DONE])
  })

  it('skips comments and non-data fields', async () => {
    const values = await collect(streamOf(': keepalive\nevent: message\ndata: x\n\ndata: [DONE]\n\n'))
    expect(values).toEqual(['x', DONE])
  })

  it('throws STREAM_CLOSED when the stream ends without [DONE]', async () => {
    await expect(collect(streamOf('data: x\n\n'))).rejects.toMatchObject({ code: 'STREAM_CLOSED' })
  })

  it('reports transport activity through the comment callback', async () => {
    const comments: string[] = []
    const values: string[] = []
    for await (const value of parseSse(new Blob([': ping\ndata: x\n\ndata: [DONE]\n\n']).stream(), comment => {
      comments.push(comment)
    })) {
      values.push(value)
    }
    expect(values).toEqual(['x', DONE])
    expect(comments).toEqual(['ping'])
  })
})
