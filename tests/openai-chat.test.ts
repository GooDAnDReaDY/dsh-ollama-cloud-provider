import assert from 'node:assert/strict'
import test from 'node:test'

import type { StreamChunk } from '@deepseek-ai/dsh-llm'

import { parseChatStream } from '../src/transports/openai-chat.ts'

function responseOf(events: string[]): Response {
  return new Response(events.map((event) => `data: ${event}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function chunkedResponse(chunks: Uint8Array[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function splitBytes(text: string): Uint8Array[] {
  const bytes = new TextEncoder().encode(text)
  return Array.from(bytes, (byte) => Uint8Array.of(byte))
}

async function collectResponse(response: Response): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of parseChatStream(response, 1000, undefined)) chunks.push(chunk)
  return chunks
}

async function collect(events: string[]): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of parseChatStream(responseOf(events), 1000, undefined)) chunks.push(chunk)
  return chunks
}

test('closes a complete SSE response on finish_reason and DONE', async () => {
  const chunks = await collect([
    '{"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}',
    '[DONE]',
  ])
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'Hi'))
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('accepts DONE without an explicit finish_reason', async () => {
  const chunks = await collect([
    '{"choices":[{"delta":{"content":"Hi"}}]}',
    '[DONE]',
  ])
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('rejects EOF before DONE after text without emitting finish', async () => {
  await assert.rejects(
    collect(['{"choices":[{"delta":{"content":"partial"}}]}']),
    /ended before \[DONE\]/i,
  )
})

test('rejects EOF before DONE after a tool call', async () => {
  await assert.rejects(
    collect([
      '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"read","arguments":"{"}}]}}]}',
    ]),
    /ended before \[DONE\]/i,
  )
})

test('rejects malformed SSE JSON instead of skipping it', async () => {
  await assert.rejects(
    collect(['{bad']),
    /invalid SSE event/i,
  )
})

test('normalizes CRLF split between chunks and splits UTF-8 safely', async () => {
  const text = 'data: {"choices":[{"delta":{"content":"Привет 世界"}}]}\r\n\r\n'
    + 'data: {"choices":[{"delta":{"content":"!"},"finish_reason":"stop"}]}\r\n\r\n'
    + 'data: [DONE]\r\n\r\n'
  const chunks = await collectResponse(chunkedResponse(splitBytes(text)))
  const content = chunks
    .filter((chunk) => chunk.type === 'text-delta')
    .map((chunk) => chunk.type === 'text-delta' ? chunk.text : '')
    .join('')
  assert.equal(content, 'Привет 世界!')
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('openai-chat stream tool-call ids do not collide across responses when id is omitted (#2)', async () => {
  const step1 = await collect([
    '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{}"}}]}}]}',
    '{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
    '[DONE]',
  ])
  const step2 = await collect([
    '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{}"}}]}}]}',
    '{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
    '[DONE]',
  ])

  const delta1 = step1.find((c) => c.type === 'tool-call-delta') as { id: string } | undefined
  const delta2 = step2.find((c) => c.type === 'tool-call-delta') as { id: string } | undefined
  assert.ok(delta1 !== undefined && delta2 !== undefined)
  assert.match(delta1.id, /^call_[0-9a-f-]{36}$/)
  assert.match(delta2.id, /^call_[0-9a-f-]{36}$/)
  assert.notEqual(delta1.id, delta2.id, 'stream tool-call ids must not collide across steps')
})

test('openai-chat stream preserves upstream tool_call id and treats empty string as missing (#2)', async () => {
  const preserved = await collect([
    '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_upstream_custom","function":{"name":"calc","arguments":"{}"}}]}}]}',
    '{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
    '[DONE]',
  ])
  const deltaPreserved = preserved.find((c) => c.type === 'tool-call-delta') as { id: string } | undefined
  assert.equal(deltaPreserved?.id, 'call_upstream_custom')

  const emptyString = await collect([
    '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"","function":{"name":"calc","arguments":"{}"}}]}}]}',
    '{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
    '[DONE]',
  ])
  const deltaEmpty = emptyString.find((c) => c.type === 'tool-call-delta') as { id: string } | undefined
  assert.match(String(deltaEmpty?.id), /^call_[0-9a-f-]{36}$/)
  assert.notEqual(deltaEmpty?.id, '')
})

test('keeps one tool-call id when upstream sends it after the first delta (#145)', async () => {
  const chunks = await collect([
    '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{\\"a\\""}}]}}]}',
    '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_upstream_late","function":{"arguments":":1}"}}]}}]}',
    '{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
    '[DONE]',
  ])
  const deltas = chunks.filter((chunk) => chunk.type === 'tool-call-delta') as Array<{ id: string }>
  const end = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call') as
    | { block: { id: string } }
    | undefined
  assert.equal(deltas.length, 1, 'the buffered delta is emitted once the id is known')
  assert.equal(String(deltas[0]?.id), 'call_upstream_late', 'the upstream id wins once it arrives')
  assert.equal(end?.block.id, deltas[0]?.id, 'block-end must reuse the emitted id')
})

test('rejects an oversized SSE event instead of buffering it (#152)', async () => {
  const huge = 'x'.repeat(1_000_001)
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(huge))
      controller.close()
    },
  })
  await assert.rejects(async () => {
    for await (const _chunk of parseChatStream(
      new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
      1000,
      undefined,
    )) {}
  }, /oversized stream event/i)
})

test('parses a non-SSE JSON completion body (#207)', async () => {
  const response = new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  const chunks = await collectResponse(response)
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'Hi'))
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('non-SSE JSON body honors firstChunkTimeoutMs and cancellation (#207)', async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start() {},
    cancel() { cancelled = true },
  })
  const keepAlive = setInterval(() => {}, 10)
  try {
    await assert.rejects(async () => {
      for await (const _chunk of parseChatStream(
        new Response(body, { headers: { 'content-type': 'application/json' } }),
        1_000,
        undefined,
        20,
      )) {}
    }, /first_chunk_timeout after 20ms/)
  } finally {
    clearInterval(keepAlive)
  }
  assert.equal(cancelled, true)
})

test('repairs malformed OpenAI tool-call arguments before emitting blocks (#197 AC-1)', async () => {
  const repairs: string[] = []
  const events = [
    JSON.stringify({
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call_repair',
            function: { name: 'read', arguments: '```json\n{"path": "a.ts",}\n```' },
          }],
        },
      }],
    }),
    JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    '[DONE]',
  ]
  const chunks: Array<Record<string, unknown>> = []
  for await (const chunk of parseChatStream(responseOf(events), 1000, undefined, 1000, (kind) => {
    repairs.push(kind)
  })) {
    chunks.push(chunk as unknown as Record<string, unknown>)
  }
  const end = chunks.find((chunk) => chunk.type === 'block-end')
  assert.equal((end?.block as { arguments?: string } | undefined)?.arguments, '{"path":"a.ts"}')
  assert.deepEqual(repairs, ['markdown-fence'])
})

test('does not fabricate a max-tokens OpenAI tool call from truncated args (#197 AC-3)', async () => {
  const chunks = await collect([
    '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_cut","function":{"name":"read","arguments":"{\\"content\\": \\"abc"}}]}}]}',
    '{"choices":[{"delta":{},"finish_reason":"length"}]}',
    '[DONE]',
  ])
  assert.equal(chunks.some((chunk) => chunk.type === 'block-start' && chunk.blockType === 'tool-call'), false)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'max-tokens' } })
})

test('starts repaired tool-call blocks before closing text blocks (#223)', async () => {
  const events = [
    JSON.stringify({
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call_order',
            function: { name: 'read', arguments: '{"path":"a.ts",}' },
          }],
        },
      }],
    }),
    JSON.stringify({ choices: [{ delta: { content: 'hello' } }] }),
    JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    '[DONE]',
  ]
  const chunks = await collect(events) as Array<Record<string, unknown>>
  const toolStart = chunks.findIndex((chunk) => chunk.type === 'block-start' && chunk.blockType === 'tool-call')
  const firstEnd = chunks.findIndex((chunk) => chunk.type === 'block-end')
  assert.ok(toolStart >= 0)
  assert.ok(firstEnd > toolStart, `tool block must start before any block-end: ${JSON.stringify(chunks)}`)
  const end = chunks.find((chunk) => chunk.type === 'block-end' && (chunk.block as { type?: string }).type === 'tool-call')
  assert.equal((end?.block as { arguments?: string } | undefined)?.arguments, '{"path":"a.ts"}')
})
