import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

import { OllamaCloudAdapter } from '../src/adapter.ts'
import { clearCatalogSnapshot } from '../src/catalog-cache.ts'
import { effectiveModel } from '../src/catalog.ts'
import { resolveConfig } from '../src/config.ts'
import { clearContextOverride, setContextOverride } from '../src/context-override.ts'
import { discoverLocalModels } from '../src/discovery.ts'
import { startMockOllama } from './mock-ollama.ts'

function paths(): { cooldownPath: string; stickyPath: string } {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ollama-adapter-'))
  return {
    cooldownPath: join(directory, 'cooldowns.json'),
    stickyPath: join(directory, 'sticky.json'),
  }
}

function ndjson(lines: string[]): Response {
  return new Response(lines.join('\n'), {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  })
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const options: GenerateOptions = {
  provider: 'ollama-cloud',
  model: 'gpt-oss:120b',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
}

test('retries a pre-response 503 with a fresh request', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) return new Response('{"error":"temporary"}', { status: 503 })
    return ndjson(['{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      retryMaxRetries: 1,
      retryBaseDelayMs: 0,
      retryMaxDelayMs: 0,
      retryJitter: 0,
    }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    ...paths(),
  })
  const chunks = await collect(adapter.stream(options))
  assert.equal(calls, 2)
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'ok'))
})

test('session context override reaches the native request body', async () => {
  let body: { options?: { num_ctx?: number } } | undefined
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as { options?: { num_ctx?: number } }
    return ndjson(['{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k', numCtx: 8192 }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    ...paths(),
  })
  try {
    setContextOverride('session-context', 16384)
    await collect(adapter.stream({ ...options, sessionId: 'session-context' as never }))
    assert.equal(body?.options?.num_ctx, 16384)
    clearContextOverride('session-context')
    await collect(adapter.stream({ ...options, sessionId: 'session-context' as never }))
    assert.equal(body?.options?.num_ctx, 8192)
  } finally {
    clearContextOverride('session-context')
  }
})

test('per-attempt timeout aborts a stalled chat attempt', async () => {
  const fetchImpl = (async (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    if (init?.signal?.aborted) {
      reject(new DOMException('aborted', 'AbortError'))
    } else {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    }
  })) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k', attemptTimeoutMs: 10, requestTimeoutMs: 5000 }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    ...paths(),
  })
  await assert.rejects(
    collect(adapter.stream(options)),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'TIMEOUT',
  )
})

test('native stream emits thinking, text, usage and finish', async () => {
  const fetchImpl = (async () => ndjson([
    '{"message":{"role":"assistant","content":"","thinking":"plan"},"done":false}',
    '{"message":{"role":"assistant","content":"Hi"},"done":false}',
    '{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","prompt_eval_count":10,"prompt_eval_cached_count":2,"eval_count":3}',
  ])) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    ...paths(),
  })
  const chunks = await collect(adapter.stream(options))
  assert.ok(chunks.some((chunk) => chunk.type === 'reasoning-delta' && chunk.text === 'plan'))
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'Hi'))
  const usage = chunks.find((chunk) => chunk.type === 'usage')
  assert.deepEqual(usage, {
    type: 'usage',
    usage: { inputTokens: 8, outputTokens: 3, totalTokens: 13, cacheReadTokens: 2 },
  })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('native stream assembles complete tool calls', async () => {
  const fetchImpl = (async () => ndjson([
    '{"message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"read","arguments":{"path":"a"}}}]},"done":false}',
    '{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop"}',
  ])) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    ...paths(),
  })
  const chunks = await collect(adapter.stream(options))
  const end = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(end?.type === 'block-end' && end.block.type === 'tool-call' ? end.block.name : '', 'read')
  assert.equal(
    end?.type === 'block-end' && end.block.type === 'tool-call' ? end.block.arguments : '',
    '{"path":"a"}',
  )
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('an invalid key rotates to the next account before streaming', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) {
      return new Response(JSON.stringify({ error: 'invalid credentials' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })
    }
    return ndjson([
      '{"message":{"role":"assistant","content":"OK"},"done":true,"done_reason":"stop"}',
    ])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'bad' }),
    resolveKey: async () => ({ key: 'bad', source: 'test' }),
    resolveKeys: async () => [
      { key: 'bad', source: 'first', label: 'first' },
      { key: 'good', source: 'second', label: 'second' },
    ],
    fetchImpl,
    ...paths(),
  })
  const chunks = await collect(adapter.stream(options))
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'OK'))
  assert.equal(calls, 2)
  assert.equal(adapter.accountHealth('bad')?.reason, 'invalid-credential')
  assert.equal(adapter.accountHealth('good'), undefined)
  const trace = adapter.routingTrace()
  assert.equal(trace[0]?.account, 'second')
})

test('OpenAI-compatible stream parses reasoning and usage', async () => {
  const body = [
    'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}',
    'data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}',
    'data: {"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}',
    'data: [DONE]',
    '',
  ].join('\n\n')
  const fetchImpl = (async () => new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k', transport: 'openai-chat' }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    ...paths(),
  })
  const chunks = await collect(adapter.stream(options))
  assert.ok(chunks.some((chunk) => chunk.type === 'reasoning-delta' && chunk.text === 'think'))
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'Hi'))
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('a single-account transport error does not create a cooldown', async () => {
  const fetchImpl = (async () => { throw new TypeError('fetch failed') }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'only', source: 'test' }),
    fetchImpl,
    ...paths(),
  })
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream(options)) {
      // Consume the stream so the adapter runs to its error path.
    }
  }, /fetch failed/)
  assert.equal(adapter.accountHealth('only'), undefined)
})

test('a single-account credential rejection still cools the key', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ error: 'invalid credentials' }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  })) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'only', source: 'test' }),
    fetchImpl,
    ...paths(),
  })
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream(options)) {
      // Consume the stream so the adapter runs to its error path.
    }
  })
  assert.equal(adapter.accountHealth('only')?.reason, 'invalid-credential')
})

test('resolveModel does not advertise an unimplemented tool projection', async () => {
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    ...paths(),
  })
  const resolved = await adapter.resolveModel('ollama-cloud', 'gpt-oss:120b')
  assert.equal('toolUpdate' in resolved, false)
})

test('a model-scoped quota rotates without cooling the key', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) {
      return new Response(JSON.stringify({ error: 'insufficient credits for this model' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })
    }
    return ndjson(['{"message":{"role":"assistant","content":"OK"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'first' }),
    resolveKey: async () => ({ key: 'first', source: 'test' }),
    resolveKeys: async () => [
      { key: 'first', source: 'first', label: 'first' },
      { key: 'second', source: 'second', label: 'second' },
    ],
    fetchImpl,
    ...paths(),
  })
  const chunks = await collect(adapter.stream(options))
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'OK'))
  assert.equal(calls, 2)
  assert.equal(adapter.accountHealth('first'), undefined)
  assert.equal(adapter.accountHealth('second'), undefined)
})

test('a model-scoped mark skips the key for that model only', async () => {
  const auths: string[] = []
  let failFirst = true
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? ''
    auths.push(auth)
    if (failFirst && auth.includes('first')) {
      return new Response(JSON.stringify({ error: 'insufficient credits for this model' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })
    }
    return ndjson(['{"message":{"role":"assistant","content":"OK"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'first' }),
    resolveKey: async () => ({ key: 'first', source: 'test' }),
    resolveKeys: async () => [
      { key: 'first', source: 'first', label: 'first' },
      { key: 'second', source: 'second', label: 'second' },
    ],
    fetchImpl,
    ...paths(),
  })

  await collect(adapter.stream(options))
  assert.deepEqual(auths, ['Bearer first', 'Bearer second'])

  auths.length = 0
  await collect(adapter.stream(options))
  assert.deepEqual(auths, ['Bearer second'])

  auths.length = 0
  failFirst = false
  await collect(adapter.stream({ ...options, model: 'other:1b' }))
  assert.deepEqual(auths, ['Bearer first'])
})

test('an unsupported model rotates without cooling the key', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) {
      return new Response(JSON.stringify({ error: 'model not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    }
    return ndjson(['{"message":{"role":"assistant","content":"OK"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'first' }),
    resolveKey: async () => ({ key: 'first', source: 'test' }),
    resolveKeys: async () => [
      { key: 'first', source: 'first', label: 'first' },
      { key: 'second', source: 'second', label: 'second' },
    ],
    fetchImpl,
    ...paths(),
  })
  await collect(adapter.stream(options))
  assert.equal(calls, 2)
  assert.equal(adapter.accountHealth('first'), undefined)
})

test('a single-account model-scoped quota leaves the key usable', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ error: 'insufficient credits for this model' }), {
    status: 403,
    headers: { 'content-type': 'application/json' },
  })) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'only' }),
    resolveKey: async () => ({ key: 'only', source: 'test' }),
    fetchImpl,
    ...paths(),
  })
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream(options)) {
      // Consume the stream so the adapter runs to its error path.
    }
  }, (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'QUOTA')
  assert.equal(adapter.accountHealth('only'), undefined)
})

test('an account-wide quota still cools the key', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) {
      return new Response(JSON.stringify({ error: 'usage limit reached' }), {
        status: 402,
        headers: { 'content-type': 'application/json' },
      })
    }
    return ndjson(['{"message":{"role":"assistant","content":"OK"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'first' }),
    resolveKey: async () => ({ key: 'first', source: 'test' }),
    resolveKeys: async () => [
      { key: 'first', source: 'first', label: 'first' },
      { key: 'second', source: 'second', label: 'second' },
    ],
    fetchImpl,
    ...paths(),
  })
  await collect(adapter.stream(options))
  assert.equal(calls, 2)
  assert.equal(adapter.accountHealth('first')?.reason, 'quota')
})

test('401/403 cools for 5 minutes and surfaces INVALID_CREDENTIAL when all accounts cool', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ error: 'unauthorized' }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  })) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'single-bad', source: 'test' }),
    fetchImpl,
    ...paths(),
  })
  // First attempt marks account as cooling
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream(options)) {}
  })
  const health = adapter.accountHealth('single-bad')
  assert.ok(health !== undefined)
  assert.equal(health.reason, 'invalid-credential')
  const cooldownDuration = health.coolingUntil - Date.now()
  assert.ok(cooldownDuration > 4 * 60 * 1000 && cooldownDuration <= 5 * 60 * 1000)

  // Second attempt finds all accounts cooling down and reports INVALID_CREDENTIAL with retry time
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream(options)) {}
  }, (err: unknown) => {
    assert.ok(err instanceof Error)
    assert.equal((err as { code?: string }).code, 'INVALID_CREDENTIAL')
    assert.match(err.message, /invalid credentials \(retry in \d+m\)/)
    return true
  })
})

test('clearCooldowns resets in-memory health and writes empty cooldown state atomically', async () => {
  const p = paths()
  const fetchImpl = (async () => new Response(JSON.stringify({ error: 'unauthorized' }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  })) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'bad-key', source: 'test' }),
    fetchImpl,
    ...p,
  })
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream(options)) {}
  })
  await adapter.flushCooldowns()
  assert.ok(adapter.accountHealth('bad-key') !== undefined)

  adapter.clearCooldowns()
  assert.equal(adapter.accountHealth('bad-key'), undefined)
  await adapter.flushCooldowns()

  const raw = await import('node:fs/promises').then((fs) => fs.readFile(p.cooldownPath, 'utf8'))
  const parsed = JSON.parse(raw) as { cooldowns?: Record<string, unknown> }
  assert.deepEqual(parsed.cooldowns, {})
})

test('a gateway timeout rotates to the next account (#138)', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) {
      return new Response('upstream timeout', { status: 504, headers: { 'content-type': 'text/plain' } })
    }
    return ndjson(['{"message":{"role":"assistant","content":"OK"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'first' }),
    resolveKey: async () => ({ key: 'first', source: 'test' }),
    resolveKeys: async () => [
      { key: 'first', source: 'first', label: 'first' },
      { key: 'second', source: 'second', label: 'second' },
    ],
    fetchImpl,
    ...paths(),
  })
  const chunks = await collect(adapter.stream(options))
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'OK'))
  assert.equal(calls, 2)
  assert.equal(adapter.accountHealth('first')?.reason, 'transport')
  assert.equal(adapter.routingTrace()[0]?.account, 'second')
})

test('persists cooldown state with restrictive permissions (#152)', async () => {
  const p = paths()
  const fetchImpl = (async () => new Response(JSON.stringify({ error: 'unauthorized' }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  })) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'bad-key', source: 'test' }),
    fetchImpl,
    ...p,
  })
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream(options)) {}
  })
  await adapter.flushCooldowns()
  const info = await stat(p.cooldownPath)
  assert.equal(info.mode & 0o777, 0o600)
})

test('an in-band quota error cools the key with the quota reason', async () => {
  const p = paths()
  const fetchImpl = (async () => ndjson(['{"error":"usage limit reached"}'])) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    ...p,
  })
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream(options)) {}
  }, (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'QUOTA')
  const health = adapter.accountHealth('k')
  assert.equal(health?.reason, 'quota')
  assert.ok((health?.coolingUntil ?? 0) - Date.now() > 9 * 60 * 1000)
})

async function waitFor(predicate: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(predicate(), true, `condition not met within ${timeoutMs}ms`)
}

function twoKeys() {
  return async () => [
    { key: 'ka', label: 'A', source: 'test' },
    { key: 'kb', label: 'B', source: 'test' },
  ]
}

test('first-chunk timeout rotates to the next account before any response (#207)', async () => {
  let calls = 0
  const logged: Array<{ ok?: boolean; error?: string }> = []
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) {
      const stalled = new ReadableStream<Uint8Array>({ start() {} })
      return new Response(stalled, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
    }
    return ndjson(['{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      firstChunkTimeoutMs: 20,
      idleChunkTimeoutMs: 5_000,
      maxAttemptTimeoutMs: 0,
    }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    resolveKeys: twoKeys(),
    fetchImpl,
    recordRequest: (_p, _m, _purpose, _account, _reason, outcome) => {
      logged.push(outcome ?? {})
    },
    ...paths(),
  })
  const chunks = await (async () => {
    const keepAlive = setInterval(() => {}, 10)
    try {
      return await collect(adapter.stream(options))
    } finally {
      clearInterval(keepAlive)
    }
  })()
  assert.equal(calls, 2)
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'ok'))
  assert.equal(logged[0]?.error, 'first_chunk_timeout')
  assert.equal(logged[0]?.ok, false)
  assert.equal(logged[1]?.ok, true)
})

test('idle chunk timeout aborts a mid-stream stall without retry (#207)', async () => {
  let calls = 0
  const logged: Array<{ error?: string }> = []
  const encoder = new TextEncoder()
  const fetchImpl = (async () => {
    calls += 1
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"message":{"role":"assistant","content":"Hi"},"done":false}\n'))
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      firstChunkTimeoutMs: 1_000,
      idleChunkTimeoutMs: 20,
      maxAttemptTimeoutMs: 0,
    }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    resolveKeys: twoKeys(),
    fetchImpl,
    recordRequest: (_p, _m, _purpose, _account, _reason, outcome) => {
      logged.push(outcome ?? {})
    },
    ...paths(),
  })
  const keepAlive = setInterval(() => {}, 10)
  try {
    await assert.rejects(
      collect(adapter.stream(options)),
      (error: unknown) => error instanceof Error && error.message.includes('idle_chunk_timeout'),
    )
  } finally {
    clearInterval(keepAlive)
  }
  assert.equal(calls, 1)
  assert.equal(logged[0]?.error, 'idle_chunk_timeout')
})

test('a long stream with regular chunks is not cut by the idle timeout (#207)', async () => {
  const encoder = new TextEncoder()
  const lines = [
    '{"message":{"role":"assistant","content":"a"},"done":false}',
    '{"message":{"role":"assistant","content":"b"},"done":false}',
    '{"message":{"role":"assistant","content":"c"},"done":false}',
    '{"message":{"role":"assistant","content":"d"},"done":false}',
    '{"message":{"role":"assistant","content":"e"},"done":true,"done_reason":"stop"}',
  ]
  let index = 0
  let cancelled = false
  const fetchImpl = (async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            if (cancelled) {
              resolve()
              return
            }
            if (index < lines.length) {
              controller.enqueue(encoder.encode(`${lines[index]}\n`))
              index += 1
            } else {
              controller.close()
            }
            resolve()
          }, 15)
        })
      },
      cancel() {
        cancelled = true
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      firstChunkTimeoutMs: 500,
      idleChunkTimeoutMs: 80,
      maxAttemptTimeoutMs: 0,
    }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  const chunks = await collect(adapter.stream(options))
  assert.ok(chunks.filter((chunk) => chunk.type === 'text-delta').length >= 5)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('concurrent requests spread across free accounts and expose counters (#205)', async () => {
  const gates: Array<() => void> = []
  const authHeaders: string[] = []
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined
    authHeaders.push(headers?.authorization ?? '')
    await new Promise<void>((resolve) => gates.push(resolve))
    return ndjson(['{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      maxConcurrentPerAccount: 1,
      queueTimeoutMs: 1_000,
    }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    resolveKeys: twoKeys(),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  const first = collect(adapter.stream(options))
  const second = collect(adapter.stream(options))
  await waitFor(() => gates.length === 2)
  assert.deepEqual([...authHeaders].sort(), ['Bearer ka', 'Bearer kb'])
  for (const release of gates.splice(0)) release()
  const [firstChunks, secondChunks] = await Promise.all([first, second])
  assert.ok(firstChunks.some((chunk) => chunk.type === 'finish'))
  assert.ok(secondChunks.some((chunk) => chunk.type === 'finish'))
  assert.deepEqual(adapter.concurrencyCounters('ka'), { inFlight: 0, queued: 0 })
  assert.deepEqual(adapter.concurrencyCounters('kb'), { inFlight: 0, queued: 0 })
})

test('a second request queues on one account and runs after the first completes (#205)', async () => {
  let calls = 0
  let releaseFirst: (() => void) | undefined
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) await new Promise<void>((resolve) => { releaseFirst = resolve })
    return ndjson(['{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k', maxConcurrentPerAccount: 1, queueTimeoutMs: 1_000 }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  const first = collect(adapter.stream(options))
  await waitFor(() => calls === 1)
  const second = collect(adapter.stream(options))
  await waitFor(() => adapter.concurrencyCounters('ka').queued === 1)
  assert.equal(calls, 1)
  assert.deepEqual(adapter.concurrencyCounters('ka'), { inFlight: 1, queued: 1 })
  releaseFirst?.()
  const [firstChunks, secondChunks] = await Promise.all([first, second])
  assert.equal(calls, 2)
  assert.ok(firstChunks.some((chunk) => chunk.type === 'finish'))
  assert.ok(secondChunks.some((chunk) => chunk.type === 'finish'))
  assert.deepEqual(adapter.concurrencyCounters('ka'), { inFlight: 0, queued: 0 })
})

test('aborting a queued request leaves the slot untouched (#205)', async () => {
  let calls = 0
  let releaseFirst: (() => void) | undefined
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) await new Promise<void>((resolve) => { releaseFirst = resolve })
    return ndjson(['{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k', maxConcurrentPerAccount: 1, queueTimeoutMs: 1_000 }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  const first = collect(adapter.stream(options))
  await waitFor(() => calls === 1)
  const controller = new AbortController()
  const second = collect(adapter.stream({ ...options, signal: controller.signal }))
  await waitFor(() => adapter.concurrencyCounters('ka').queued === 1)
  controller.abort()
  await assert.rejects(second, (error: unknown) =>
    (error as { name?: string } | null | undefined)?.name === 'AbortError')
  assert.equal(calls, 1)
  assert.deepEqual(adapter.concurrencyCounters('ka'), { inFlight: 1, queued: 0 })
  releaseFirst?.()
  await first
  assert.equal(calls, 1)
  assert.deepEqual(adapter.concurrencyCounters('ka'), { inFlight: 0, queued: 0 })
})

test('an attempt error releases its concurrency slot (#205)', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) throw new Error('socket reset')
    return ndjson(['{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k', maxConcurrentPerAccount: 1, queueTimeoutMs: 1_000 }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  await assert.rejects(collect(adapter.stream(options)),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'TRANSPORT')
  assert.deepEqual(adapter.concurrencyCounters('ka'), { inFlight: 0, queued: 0 })
  const chunks = await collect(adapter.stream(options))
  assert.equal(calls, 2)
  assert.ok(chunks.some((chunk) => chunk.type === 'finish'))
})

test('circuit breaker opens after consecutive 503s and recovers through half-open (#201)', async () => {
  let now = 10_000
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (now < 35_000) return new Response('{"error":"unavailable"}', { status: 503 })
    return ndjson(['{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      circuitBreakerEnabled: true,
      circuitBreakerFailureThreshold: 5,
      circuitBreakerWindowMs: 60_000,
      circuitBreakerOpenMs: 30_000,
    }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    fetchImpl,
    now: () => now,
    recordRequest: () => {},
    ...paths(),
  })
  for (let index = 0; index < 5; index += 1) {
    await assert.rejects(collect(adapter.stream(options)),
      (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'SERVER')
  }
  assert.equal(calls, 5)
  assert.equal(adapter.circuitState().state, 'open')
  await assert.rejects(collect(adapter.stream(options)),
    (error: unknown) => error instanceof Error
      && (error as { code?: string }).code === 'SERVER'
      && /circuit breaker/.test(error.message))
  assert.equal(calls, 5)
  now += 30_000
  const chunks = await collect(adapter.stream(options))
  assert.equal(calls, 6)
  assert.equal(adapter.circuitState().state, 'closed')
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'ok'))
})

test('client errors and aborts never open the circuit breaker (#201)', async () => {
  const fetchImpl = (async () => new Response('{"error":"bad request"}', { status: 400 })) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k', circuitBreakerFailureThreshold: 5 }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  for (let index = 0; index < 10; index += 1) {
    await assert.rejects(collect(adapter.stream(options)))
  }
  assert.equal(adapter.circuitState().state, 'closed')

  const controller = new AbortController()
  const abortFetch = (async (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    if (init?.signal?.aborted === true) reject(new DOMException('aborted', 'AbortError'))
    controller.abort()
  })) as typeof fetch
  const abortAdapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k', circuitBreakerFailureThreshold: 1 }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    fetchImpl: abortFetch,
    recordRequest: () => {},
    ...paths(),
  })
  await assert.rejects(collect(abortAdapter.stream({ ...options, signal: controller.signal })))
  assert.equal(abortAdapter.circuitState().state, 'closed')
})

test('Retry-After header drives the account cooldown window (#201)', async () => {
  const fetchImpl = (async () => new Response('{"error":"rate limited"}', {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '120' },
  })) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'key-rate', label: 'A', source: 'test' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  const before = Date.now()
  await assert.rejects(collect(adapter.stream(options)),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'RATE_LIMIT')
  const health = adapter.accountHealth('key-rate')
  assert.equal(health?.reason, 'rate-limit')
  const delay = (health?.coolingUntil ?? 0) - before
  assert.ok(delay >= 100_000 && delay <= 140_000, `unexpected cooldown ${delay}`)
})

test('abort interrupts the pre-response retry wait (#201)', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    return new Response('{"error":"temporary"}', { status: 503 })
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      retryMaxRetries: 1,
      retryBaseDelayMs: 60_000,
      retryMaxDelayMs: 60_000,
      retryJitter: 0,
    }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  const controller = new AbortController()
  const started = Date.now()
  setTimeout(() => controller.abort(), 20)
  await assert.rejects(
    collect(adapter.stream({ ...options, signal: controller.signal })),
    (error: unknown) => (error as { name?: string } | null | undefined)?.name === 'AbortError',
  )
  assert.equal(calls, 1)
  assert.ok(Date.now() - started < 1_000, 'abort must not wait for the retry delay')
})

test('Retry-After header replaces the in-adapter retry backoff (#201)', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) {
      return new Response('{"error":"temporary"}', {
        status: 503,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
      })
    }
    return ndjson(['{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      retryMaxRetries: 1,
      retryBaseDelayMs: 60_000,
      retryMaxDelayMs: 60_000,
      retryJitter: 0,
    }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  const started = Date.now()
  const chunks = await collect(adapter.stream(options))
  assert.equal(calls, 2)
  assert.ok(Date.now() - started < 1_000, 'Retry-After must replace the default retry delay')
  assert.ok(chunks.some((chunk) => chunk.type === 'finish'))
})

test('a mid-stream error releases its concurrency slot (#205)', async () => {
  const encoder = new TextEncoder()
  const fetchImpl = (async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"message":{"role":"assistant","content":"Hi"},"done":false}\n'))
        controller.error(new Error('socket closed'))
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k', maxConcurrentPerAccount: 1, queueTimeoutMs: 1_000 }),
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  await assert.rejects(collect(adapter.stream(options)))
  assert.deepEqual(adapter.concurrencyCounters('ka'), { inFlight: 0, queued: 0 })
})

test('falls back to the next model when the primary is exhausted pre-response (#189 AC-1)', async () => {
  const calls: string[] = []
  const recorded: Array<{ model: string; outcome: Record<string, unknown> | undefined }> = []
  const warnings: string[] = []
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string }
    calls.push(body.model)
    if (body.model === 'qwen3-coder') {
      return new Response('{"error":"unavailable"}', { status: 503 })
    }
    return ndjson(['{"message":{"content":"fallback ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      circuitBreakerEnabled: false,
      fallbackChains: [{ pattern: 'qwen3-coder*', fallbacks: ['deepseek-v3.2'] }],
    }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    recordRequest: (_provider, model, _purpose, _account, _reason, outcome) => {
      recorded.push({ model, outcome: outcome as Record<string, unknown> | undefined })
    },
    warn: (message) => { warnings.push(message) },
    ...paths(),
  })
  const chunks = await collect(adapter.stream({ ...options, model: 'qwen3-coder' }))
  assert.deepEqual(calls, ['qwen3-coder', 'deepseek-v3.2'])
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'fallback ok'))
  const fallback = recorded.find((entry) => entry.outcome?.requestedModel === 'qwen3-coder')
  assert.equal(fallback?.model, 'deepseek-v3.2')
  assert.equal(fallback?.outcome?.servedModel, 'deepseek-v3.2')
  assert.equal(fallback?.outcome?.fallbackReason, 'SERVER')
  assert.equal(fallback?.outcome?.ok, true)
  assert.ok(warnings.some((message) => message.includes('qwen3-coder -> deepseek-v3.2')))
  assert.equal(adapter.routingTrace()[0]?.fallback, true)
})

test('does not fall back after the primary streamed content (#189 AC-2)', async () => {
  const calls: string[] = []
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string }
    calls.push(body.model)
    return ndjson(['{"message":{"content":"partial"},"done":false}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      circuitBreakerEnabled: false,
      fallbackChains: [{ pattern: 'qwen3-coder*', fallbacks: ['deepseek-v3.2'] }],
    }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  await assert.rejects(
    collect(adapter.stream({ ...options, model: 'qwen3-coder' })),
    /ended before done:true/i,
  )
  assert.deepEqual(calls, ['qwen3-coder'])
})

test('a cyclic fallback chain tries each model at most once (#189 AC-3)', async () => {
  const calls: string[] = []
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string }
    calls.push(body.model)
    return new Response('{"error":"unavailable"}', { status: 503 })
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      circuitBreakerEnabled: false,
      fallbackChains: [{ pattern: 'model-a', fallbacks: ['model-b', 'model-a'] }],
    }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  await assert.rejects(
    collect(adapter.stream({ ...options, model: 'model-a' })),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'SERVER',
  )
  assert.deepEqual(calls, ['model-a', 'model-b'])
})

test('vision requests skip fallback models without image support (#189 AC-4)', async () => {
  const calls: string[] = []
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string }
    calls.push(body.model)
    if (body.model === 'primary-vision') {
      return new Response('{"error":"unavailable"}', { status: 503 })
    }
    return ndjson(['{"message":{"content":"seen"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      circuitBreakerEnabled: false,
      manualModels: [
        { id: 'text-only', image: false },
        { id: 'vision-model', image: true },
      ],
      fallbackChains: [{ pattern: 'primary-vision*', fallbacks: ['text-only', 'vision-model'] }],
    }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    resolveAttachments: () => ({} as never),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  const visionOptions: GenerateOptions = {
    ...options,
    model: 'primary-vision',
    messages: [{
      role: 'user',
      content: [{
        type: 'image',
        offloaded: true,
        attachment: { attachmentId: 'img-1', name: 'x.png', bytes: 1, width: 1, height: 1 } as never,
      }],
    }],
  }
  const chunks = await collect(adapter.stream(visionOptions))
  assert.deepEqual(calls, ['primary-vision', 'vision-model'])
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'seen'))
})

test('a repaired tool call increments request-log repairedToolCalls and debug log (#197 R-4)', async () => {
  const recorded: Array<Record<string, unknown> | undefined> = []
  const debug: string[] = []
  const fetchImpl = (async () => ndjson([
    JSON.stringify({
      message: {
        tool_calls: [{
          function: { name: 'read', arguments: '```json\n{"path": "a.ts",}\n```' },
        }],
      },
      done: true,
      done_reason: 'stop',
    }),
  ])) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    debug: (message) => { debug.push(message) },
    recordRequest: (_provider, _model, _purpose, _account, _reason, outcome) => {
      recorded.push(outcome as Record<string, unknown> | undefined)
    },
    ...paths(),
  })
  await collect(adapter.stream(options))
  assert.equal(recorded.at(-1)?.repairedToolCalls, 1)
  assert.equal(debug.length, 1)
  assert.match(debug[0] ?? '', /repaired malformed tool-call arguments/)
})

test('calibrates the real context limit and retries once with a lower num_ctx (#204 AC-1)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ollama-calibration-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const base = 'https://context-calibration.example'
    const bodies: Array<{ options?: { num_ctx?: number } }> = []
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { options?: { num_ctx?: number } }
      bodies.push(body)
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ error: 'context length exceeded: maximum is 65536' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      return ndjson(['{"message":{"content":"ok"},"done":true,"done_reason":"stop"}'])
    }) as typeof fetch
    const config = resolveConfig({
      apiKey: 'k',
      apiBase: base,
      numCtx: 131072,
      circuitBreakerEnabled: false,
    })
    const adapter = new OllamaCloudAdapter({
      config: () => config,
      resolveKey: async () => ({ key: 'k', source: 'test' }),
      fetchImpl,
      recordRequest: () => {},
      ...paths(),
    })
    const chunks = await collect(adapter.stream(options))
    assert.equal(bodies.length, 2)
    assert.equal(bodies[0]?.options?.num_ctx, 131072)
    assert.equal(bodies[1]?.options?.num_ctx, 65536)
    assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'ok'))
    const cachePath = join(home, 'cache', 'dsh-ollama-cloud', 'catalog.json')
    const cache = JSON.parse(readFileSync(cachePath, 'utf8')) as {
      calibrated?: Record<string, { calibratedContextWindow?: number }>
    }
    assert.equal(cache.calibrated?.['gpt-oss:120b']?.calibratedContextWindow, 65536)
    assert.equal(effectiveModel('gpt-oss:120b', config).contextWindow, 65536)
  } finally {
    clearCatalogSnapshot()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('prompt-too-long retry never trims messages and returns a clear context error (#204 AC-2)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ollama-calibration-big-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const bodies: Array<{ options?: { num_ctx?: number }; messages?: unknown }> = []
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { options?: { num_ctx?: number }; messages?: unknown }
      bodies.push(body)
      return new Response(JSON.stringify({ error: 'context length exceeded: maximum is 65536' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    const adapter = new OllamaCloudAdapter({
      config: () => resolveConfig({ apiKey: 'k', numCtx: 131072, circuitBreakerEnabled: false }),
      resolveKey: async () => ({ key: 'k', source: 'test' }),
      fetchImpl,
      recordRequest: () => {},
      ...paths(),
    })
    await assert.rejects(
      collect(adapter.stream(options)),
      (error: unknown) => error instanceof Error
        && /Actual context limit: 65536 tokens/.test(error.message)
        && /Reduce the conversation context/.test(error.message),
    )
    assert.equal(bodies.length, 2, 'exactly one safe retry')
    assert.equal(bodies[0]?.options?.num_ctx, 131072)
    assert.equal(bodies[1]?.options?.num_ctx, 65536)
    assert.deepEqual(bodies[1]?.messages, bodies[0]?.messages, 'messages must not be trimmed')
  } finally {
    clearCatalogSnapshot()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('ordinary 400 responses do not retry or calibrate (#204 AC-3)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ollama-calibration-400-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return new Response('{"error":"invalid temperature"}', {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    const adapter = new OllamaCloudAdapter({
      config: () => resolveConfig({ apiKey: 'k', numCtx: 131072, circuitBreakerEnabled: false }),
      resolveKey: async () => ({ key: 'k', source: 'test' }),
      fetchImpl,
      recordRequest: () => {},
      ...paths(),
    })
    await assert.rejects(collect(adapter.stream(options)))
    assert.equal(calls, 1)
    assert.equal(existsSync(join(home, 'cache', 'dsh-ollama-cloud', 'catalog.json')), false)
  } finally {
    clearCatalogSnapshot()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('probes all accounts with bounded timeout and no key leakage (#191 AC-1)', async () => {
  const keys = [
    { key: 'good-secret', source: 'test', label: 'A' },
    { key: 'bad-secret', source: 'test', label: 'B' },
    { key: 'slow-secret', source: 'test', label: 'C' },
  ]
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization')
    if (auth === 'Bearer good-secret') {
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (auth === 'Bearer bad-secret') {
      return new Response('{"error":"unauthorized"}', { status: 401 })
    }
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'good-secret',
      usageUrl: 'https://probe.example/api/usage',
    }),
    resolveKey: async () => keys[0]!,
    resolveKeys: async () => keys,
    fetchImpl,
    probeTimeoutMs: 30,
    now: () => 1000,
    ...paths(),
  })
  const rows = await adapter.probeAccounts()
  assert.equal(rows.length, 3)
  const byId = new Map(rows.map((row) => [row.accountId, row]))
  assert.equal(byId.get('A')?.ok, true)
  assert.equal(byId.get('A')?.httpStatus, 200)
  assert.equal(byId.get('B')?.ok, false)
  assert.equal(byId.get('B')?.httpStatus, 401)
  assert.equal(byId.get('C')?.ok, false)
  assert.match(byId.get('C')?.errorSummary ?? '', /timeout/)
  assert.equal(byId.get('C')?.httpStatus, null)
  const serialized = JSON.stringify(rows)
  for (const key of ['good-secret', 'bad-secret', 'slow-secret']) {
    assert.equal(serialized.includes(key), false)
  }
  for (const row of rows) {
    assert.equal(typeof row.cooldownUntil, 'number')
    assert.equal(typeof row.cooldownReason, 'string')
    assert.equal(typeof row.modelScopedCooldownsCount, 'number')
  }
})

test('account probe timeout holds even when fetch ignores AbortSignal (#222)', async () => {
  const fetchImpl = (async () => new Promise<Response>(() => {})) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k', usageUrl: 'https://probe.example/api/usage' }),
    resolveKey: async () => ({ key: 'k', source: 'test', label: 'A' }),
    resolveKeys: async () => [{ key: 'k', source: 'test', label: 'A' }],
    fetchImpl,
    probeTimeoutMs: 20,
    ...paths(),
  })
  const rows = await Promise.race([
    adapter.probeAccounts(),
    new Promise<never>((_resolve, reject) => {
      const guard = setTimeout(() => reject(new Error('probe hung past its timeout')), 1_000)
      guard.unref?.()
    }),
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.ok, false)
  assert.equal(rows[0]?.httpStatus, null)
  assert.match(rows[0]?.errorSummary ?? '', /timeout after 20ms/)
})

test('clearAccountCooldowns resets one account and keeps the other (#191 AC-2)', async () => {
  const files = paths()
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    return new Response('{"error":"rate limited"}', {
      status: 429,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'ka', circuitBreakerEnabled: false }),
    resolveKey: async () => ({ key: 'ka', source: 'test', label: 'A' }),
    resolveKeys: async () => [
      { key: 'ka', source: 'test', label: 'A' },
      { key: 'kb', source: 'test', label: 'B' },
    ],
    fetchImpl,
    recordRequest: () => {},
    ...files,
  })
  await assert.rejects(collect(adapter.stream(options)))
  assert.equal(calls, 2)
  assert.equal(adapter.accountHealth('ka')?.reason, 'rate-limit')
  assert.equal(adapter.accountHealth('kb')?.reason, 'rate-limit')
  assert.equal(adapter.clearAccountCooldowns('ka'), true)
  await adapter.flushCooldowns()
  assert.equal(adapter.accountHealth('ka'), undefined)
  assert.equal(adapter.accountHealth('kb')?.reason, 'rate-limit')
  const persisted = JSON.parse(readFileSync(files.cooldownPath, 'utf8')) as { cooldowns: Record<string, unknown> }
  assert.equal(Object.keys(persisted.cooldowns).length, 1)
  const directory = files.cooldownPath.slice(0, files.cooldownPath.lastIndexOf('/') >= 0
    ? files.cooldownPath.lastIndexOf('/')
    : files.cooldownPath.lastIndexOf('\\'))
  assert.deepEqual(readdirSync(directory).filter((name) => name.endsWith('.tmp')), [])
})

test('auto transport fallback retries openai-chat after a native 500 and remembers the pair (#206 AC-1, AC-2)', async () => {
  const urls: string[] = []
  const accepts: string[] = []
  const outcomes: Array<Record<string, unknown> | undefined> = []
  const warnings: string[] = []
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    urls.push(String(url))
    accepts.push(new Headers(init?.headers).get('accept') ?? '')
    if (String(url).includes('/api/chat')) {
      return new Response('{"error":"native protocol failure"}', {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }
    const body = [
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}',
      'data: {"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}',
      'data: [DONE]',
      '',
    ].join('\n\n')
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
  let now = 1_000_000
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      autoTransportFallback: true,
      circuitBreakerEnabled: false,
    }),
    resolveKey: async () => ({ key: 'k', source: 'test', label: 'A' }),
    fetchImpl,
    recordRequest: (_provider, _model, _purpose, _account, _reason, outcome) => {
      outcomes.push(outcome as Record<string, unknown> | undefined)
    },
    warn: (message) => { warnings.push(message) },
    now: () => now,
    ...paths(),
  })
  const chunks = await collect(adapter.stream(options))
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'ok'))
  assert.equal(urls.length, 2)
  assert.match(urls[0] ?? '', /\/api\/chat$/)
  assert.match(urls[1] ?? '', /\/v1\/chat\/completions$/)
  assert.equal(accepts[0], 'application/x-ndjson')
  assert.equal(accepts[1], 'text/event-stream')
  assert.equal(outcomes.at(-1)?.ok, true)
  assert.equal(outcomes.at(-1)?.transportUsed, 'openai-chat')
  assert.equal(outcomes.at(-1)?.transportFallback, true)
  assert.ok(warnings.some((line) => line.includes('transport fallback')))

  await collect(adapter.stream(options))
  assert.equal(urls.length, 3)
  assert.match(urls[2] ?? '', /\/v1\/chat\/completions$/)
  assert.equal(accepts[2], 'text/event-stream')
  assert.equal(outcomes.at(-1)?.transportUsed, 'openai-chat')
  assert.equal(outcomes.at(-1)?.ok, true)

  now += 31 * 60_000
  await collect(adapter.stream(options))
  assert.equal(urls.length, 5)
  assert.match(urls[3] ?? '', /\/api\/chat$/)
  assert.match(urls[4] ?? '', /\/v1\/chat\/completions$/)
  assert.equal(accepts[3], 'application/x-ndjson')
  assert.equal(accepts[4], 'text/event-stream')
})

test('auto transport fallback does not switch on 401/429 (#206 AC-3)', async () => {
  for (const status of [401, 429]) {
    const urls: string[] = []
    const adapter = new OllamaCloudAdapter({
      config: () => resolveConfig({
        apiKey: 'k',
        autoTransportFallback: true,
        circuitBreakerEnabled: false,
      }),
      resolveKey: async () => ({ key: 'k', source: 'test', label: 'A' }),
      fetchImpl: (async (url: string) => {
        urls.push(String(url))
        return new Response('{"error":"credentials or quota"}', {
          status,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch,
      recordRequest: () => {},
      ...paths(),
    })
    await assert.rejects(collect(adapter.stream(options)))
    assert.equal(urls.length, 1)
    assert.match(urls[0] ?? '', /\/api\/chat$/)
  }
})

test('auto transport fallback does not switch after streaming started (#206 AC-4)', async () => {
  const urls: string[] = []
  const encoder = new TextEncoder()
  const fetchImpl = (async (url: string) => {
    urls.push(String(url))
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"message":{"role":"assistant","content":"hi"},"done":false}\n'))
        controller.error(new Error('stream broke mid-flight'))
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      autoTransportFallback: true,
      circuitBreakerEnabled: false,
      streamIdleTimeoutMs: 1_000,
    }),
    resolveKey: async () => ({ key: 'k', source: 'test', label: 'A' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  await assert.rejects(collect(adapter.stream(options)))
  assert.equal(urls.length, 1)
})

test('auto transport fallback respects an explicit per-model transport (#206 R-1)', async () => {
  const urls: string[] = []
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      autoTransportFallback: true,
      modelTransports: { 'gpt-oss:120b': 'native' },
      circuitBreakerEnabled: false,
    }),
    resolveKey: async () => ({ key: 'k', source: 'test', label: 'A' }),
    fetchImpl: (async (url: string) => {
      urls.push(String(url))
      return new Response('{"error":"native failure"}', { status: 500 })
    }) as typeof fetch,
    recordRequest: () => {},
    ...paths(),
  })
  await assert.rejects(collect(adapter.stream(options)))
  assert.equal(urls.length, 1)
})

test('auto transport fallback retries the other transport after a malformed response (#206 R-1)', async () => {
  const urls: string[] = []
  const accepts: string[] = []
  const outcomes: Array<Record<string, unknown> | undefined> = []
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      transport: 'openai-chat',
      autoTransportFallback: true,
      circuitBreakerEnabled: false,
    }),
    resolveKey: async () => ({ key: 'k', source: 'test', label: 'A' }),
    fetchImpl: (async (url: string, init?: RequestInit) => {
      urls.push(String(url))
      accepts.push(new Headers(init?.headers).get('accept') ?? '')
      if (String(url).includes('/v1/chat/completions')) {
        return new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return ndjson(['{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}'])
    }) as typeof fetch,
    recordRequest: (_provider, _model, _purpose, _account, _reason, outcome) => {
      outcomes.push(outcome as Record<string, unknown> | undefined)
    },
    ...paths(),
  })
  const chunks = await collect(adapter.stream(options))
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'ok'))
  assert.equal(urls.length, 2)
  assert.match(urls[0] ?? '', /\/v1\/chat\/completions$/)
  assert.match(urls[1] ?? '', /\/api\/chat$/)
  assert.equal(accepts[0], 'text/event-stream')
  assert.equal(accepts[1], 'application/x-ndjson')
  assert.equal(outcomes.at(-1)?.transportFallback, true)
  assert.equal(outcomes.at(-1)?.transportUsed, 'native')
  assert.equal(adapter.routingTrace().filter((entry) => entry.ok).length, 1)
})

test('auto transport fallback does not rotate or cool accounts on protocol 500 (#206, #233)', async () => {
  const urls: string[] = []
  const auths: string[] = []
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    urls.push(String(url))
    auths.push(new Headers(init?.headers).get('authorization') ?? '')
    if (String(url).includes('/api/chat')) {
      return new Response('{"error":"native protocol failure"}', { status: 500 })
    }
    return new Response(
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'ka',
      autoTransportFallback: true,
      circuitBreakerEnabled: false,
    }),
    resolveKey: async () => ({ key: 'ka', source: 'test', label: 'A' }),
    resolveKeys: async () => [
      { key: 'ka', source: 'test', label: 'A' },
      { key: 'kb', source: 'test', label: 'B' },
    ],
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  await collect(adapter.stream(options))
  assert.deepEqual(urls.map((url) => url.endsWith('/api/chat') ? 'native' : 'openai-chat'), ['native', 'openai-chat'])
  assert.deepEqual(auths, ['Bearer ka', 'Bearer ka'])
  assert.equal(adapter.accountHealth('ka'), undefined)
  assert.equal(adapter.accountHealth('kb'), undefined)
  assert.equal(adapter.routingTrace().filter((entry) => entry.ok).length, 1)
})

test('auto transport fallback covers 422 and 502 responses (#206 R-1)', async () => {
  for (const status of [422, 502]) {
    const urls: string[] = []
    const adapter = new OllamaCloudAdapter({
      config: () => resolveConfig({
        apiKey: 'k',
        autoTransportFallback: true,
        circuitBreakerEnabled: false,
      }),
      resolveKey: async () => ({ key: 'k', source: 'test', label: 'A' }),
      fetchImpl: (async (url: string) => {
        urls.push(String(url))
        if (String(url).includes('/api/chat')) return new Response('{"error":"protocol failure"}', { status })
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }) as typeof fetch,
      recordRequest: () => {},
      ...paths(),
    })
    await collect(adapter.stream(options))
    assert.equal(urls.length, 2)
    assert.match(urls[1] ?? '', /\/v1\/chat\/completions$/)
  }
})

test('pingModel sends a minimal native request and reports diagnostics (#208 AC-1)', async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = []
  const outcomes: Array<Record<string, unknown> | undefined> = []
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
    if (String(url).includes('/api/chat')) {
      return ndjson(['{"message":{"role":"assistant","content":"OK"},"done":true,"done_reason":"stop"}'])
    }
    return new Response(
      'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k', autoTransportFallback: false }),
    resolveKey: async () => ({ key: 'k', source: 'test', label: 'acc1' }),
    resolveKeys: async () => [{ key: 'k', source: 'test', label: 'acc1' }],
    fetchImpl,
    recordRequest: (_provider, _model, purpose, _account, _reason, outcome) => {
      outcomes.push({ purpose, ...(outcome as Record<string, unknown> | undefined) })
    },
    ...paths(),
  })
  const result = await adapter.pingModel({ modelId: 'deepseek-v3.2', transport: 'openai-chat' })
  assert.equal(result.ok, true)
  assert.equal(result.modelId, 'deepseek-v3.2')
  assert.equal(result.accountLabel, 'acc1')
  assert.equal(result.transport, 'openai-chat')
  assert.equal(typeof result.ttftMs, 'number')
  assert.equal(typeof result.totalMs, 'number')
  assert.equal(result.httpStatus, 200)
  assert.equal(requests.length, 1)
  assert.match(requests[0]?.url ?? '', /\/v1\/chat\/completions$/)
  assert.equal(requests[0]?.body.max_tokens, 16)
  assert.equal(requests[0]?.body.stream, true)
  assert.equal(outcomes.at(-1)?.isProbe, true)
  assert.equal(outcomes.at(-1)?.ok, true)
  assert.equal(outcomes.at(-1)?.transportUsed, 'openai-chat')

  const nativeRequests: Array<Record<string, unknown>> = []
  const nativeAdapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'k', source: 'test', label: 'acc1' }),
    resolveKeys: async () => [{ key: 'k', source: 'test', label: 'acc1' }],
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      nativeRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return ndjson(['{"message":{"role":"assistant","content":"OK"},"done":true,"done_reason":"stop"}'])
    }) as typeof fetch,
    recordRequest: () => {},
    ...paths(),
  })
  await nativeAdapter.pingModel({ modelId: 'deepseek-v3.2' })
  const nativeOptions = nativeRequests[0]?.options as { num_predict?: number } | undefined
  assert.equal(nativeOptions?.num_predict, 16)
  assert.equal(nativeRequests[0]?.think, false)
})

test('pingModel sanitizes upstream 503 failures (#208 AC-2)', async () => {
  const outcomes: Array<Record<string, unknown> | undefined> = []
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k', circuitBreakerEnabled: false }),
    resolveKey: async () => ({ key: 'k', source: 'test', label: 'acc1' }),
    resolveKeys: async () => [{ key: 'k', source: 'test', label: 'acc1' }],
    fetchImpl: (async () => new Response(
      '{"error":"upstream unavailable ollama_secret_999 /home/vadim/.dsh 192.168.1.111"}',
      { status: 503 },
    )) as typeof fetch,
    recordRequest: (_provider, _model, _purpose, _account, _reason, outcome) => {
      outcomes.push(outcome as Record<string, unknown> | undefined)
    },
    ...paths(),
  })
  const result = await adapter.pingModel({ modelId: 'deepseek-v3.2' })
  assert.equal(result.ok, false)
  assert.equal(result.httpStatus, 503)
  assert.ok((result.errorSummary ?? '').length > 0)
  assert.equal((result.errorSummary ?? '').includes('ollama_secret_999'), false)
  assert.equal((result.errorSummary ?? '').includes('/home/vadim'), false)
  assert.equal((result.errorSummary ?? '').includes('192.168.1.111'), false)
  assert.equal(outcomes.at(-1)?.isProbe, true)
  assert.equal(outcomes.at(-1)?.ok, false)
  assert.equal(outcomes.at(-1)?.error, 'SERVER')
})

test('local model without an eligible local backend returns MODEL_UNSUPPORTED (#246)', async () => {
  const mock = await startMockOllama()
  try {
    await discoverLocalModels(mock.url, '')
    let calls = 0
    const local = {
      key: '',
      source: 'local',
      label: 'local',
      kind: 'local' as const,
      apiBase: mock.url,
      identity: `local|${mock.url}`,
    }
    const adapter = new OllamaCloudAdapter({
      config: () => resolveConfig({
        apiKey: 'k',
        circuitBreakerEnabled: false,
        accounts: [{ label: 'local', kind: 'local', apiBase: mock.url }],
      }),
      resolveKey: async () => local,
      resolveKeys: async () => [local],
      fetchImpl: (async () => {
        calls += 1
        return ndjson(['{"message":{"role":"assistant","content":"nope"},"done":true,"done_reason":"stop"}'])
      }) as typeof fetch,
      recordRequest: () => {},
      ...paths(),
    })
    await assert.rejects(
      collect(adapter.stream({ ...options, model: 'local/not-installed' })),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal((error as { code?: string }).code, 'MODEL_UNSUPPORTED')
        assert.match(error.message, /local model/i)
        return true
      },
    )
    assert.equal(calls, 0)
  } finally {
    await mock.close()
  }
})

test('pingModel routes local models to the local backend without auth (#244)', async () => {
  const mock = await startMockOllama()
  try {
    await discoverLocalModels(mock.url, '')
    const local = {
      key: '',
      source: 'local',
      label: 'local',
      kind: 'local' as const,
      apiBase: mock.url,
      identity: `local|${mock.url}`,
    }
    const adapter = new OllamaCloudAdapter({
      config: () => resolveConfig({
        apiKey: 'cloud',
        circuitBreakerEnabled: false,
        accounts: [{ label: 'local', kind: 'local', apiBase: mock.url }],
      }),
      resolveKey: async () => local,
      resolveKeys: async () => [local],
      fetchImpl: fetch,
      recordRequest: () => {},
      ...paths(),
    })
    const result = await adapter.pingModel({ modelId: 'local/gpt-oss:120b' })
    assert.equal(result.ok, true)
    assert.equal(result.accountLabel, 'local')
    assert.equal(result.transport, 'native')
    const chat = mock.requests.find((entry) => entry.path === '/api/chat')
    assert.equal(chat?.headers.authorization, undefined)
    assert.equal((chat?.body as { model?: string } | undefined)?.model, 'gpt-oss:120b')
  } finally {
    await mock.close()
  }
})

test('pingModel respects the pinned activeAccount when no accountId is given (#232)', async () => {
  let authorization = ''
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'ka', activeAccount: 'B' }),
    resolveKey: async () => ({ key: 'ka', source: 'test', label: 'A' }),
    resolveKeys: async () => [
      { key: 'ka', source: 'test', label: 'A' },
      { key: 'kb', source: 'test', label: 'B' },
    ],
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      authorization = new Headers(init?.headers).get('authorization') ?? ''
      return ndjson(['{"message":{"role":"assistant","content":"OK"},"done":true,"done_reason":"stop"}'])
    }) as typeof fetch,
    recordRequest: () => {},
    ...paths(),
  })
  const result = await adapter.pingModel({ modelId: 'deepseek-v3.2' })
  assert.equal(result.ok, true)
  assert.equal(result.accountLabel, 'B')
  assert.equal(authorization, 'Bearer kb')
})

test('hard budget guardrail blocks before the next network call (#192 AC-2, #244)', async () => {
  const warnings: string[] = []
  const outcomes: Array<Record<string, unknown> | undefined> = []
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    return ndjson([
      '{"message":{"role":"assistant","content":"ok"},"done":false}',
      '{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","prompt_eval_count":6,"eval_count":0}',
    ])
  }) as typeof fetch
  const config = resolveConfig({
    apiKey: 'k',
    priceOverrides: { m: { input: 1_000_000, output: 0 } },
    budgetGuardrails: { dailySpendUsdLimit: 5, hardLimitAction: 'block' },
  })
  const adapter = new OllamaCloudAdapter({
    config: () => config,
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    warn: (message) => warnings.push(message),
    recordRequest: (_provider, _model, _purpose, _account, _reason, outcome) => {
      outcomes.push(outcome as Record<string, unknown> | undefined)
    },
    ...paths(),
  })
  await collect(adapter.stream({ ...options, model: 'm' }))
  assert.equal(calls, 1)
  await assert.rejects(
    collect(adapter.stream({ ...options, model: 'm' })),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /budget guardrail/i)
      assert.match(error.message, /\$6\.00/)
      assert.match(error.message, /\$5\.00/)
      assert.match(error.message, /estimated/i)
      return true
    },
  )
  assert.equal(calls, 1, 'blocked request must not touch the network')
  const ping = await adapter.pingModel({ modelId: 'gpt-5.4-luna' })
  assert.equal(ping.ok, false)
  assert.match(ping.errorSummary ?? '', /budget guardrail/i)
  assert.equal(ping.httpStatus, 0)
  assert.equal(calls, 1, 'blocked ping must not touch the network')
  assert.equal(outcomes.at(-1)?.error, 'BUDGET_LIMIT')
  assert.equal(outcomes.at(-1)?.isProbe, true)
  assert.equal(warnings.length, 1)
})

test('hidden models stay resolvable by direct id while absent from the picker (#198 AC-2)', async () => {
  const config = resolveConfig({
    apiKey: 'k',
    showAllModels: true,
    hiddenModels: ['hidden:1b'],
    pinnedModels: ['pinned:1b'],
  })
  const fetchImpl = (async (input: string | URL | Request) => {
    const href = String(input)
    const body = href.includes('/api/tags')
      ? { models: [] }
      : {
          models: [
            { slug: 'alpha:1b', display_name: 'Alpha', context_window: 4096, visibility: 'list', supported_in_api: true },
            { slug: 'hidden:1b', display_name: 'Hidden', context_window: 4096, visibility: 'list', supported_in_api: true },
            { slug: 'pinned:1b', display_name: 'Pinned', context_window: 4096, visibility: 'list', supported_in_api: true },
          ],
        }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => config,
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl,
    recordRequest: () => {},
    ...paths(),
  })
  const listed = await adapter.listModels('ollama-cloud')
  const ids = listed.map((model) => model.id)
  assert.equal(ids.includes('hidden:1b'), false)
  assert.equal(ids[0], 'pinned:1b')
  const resolved = await adapter.resolveModel('ollama-cloud', 'hidden:1b')
  assert.equal(resolved.id, 'hidden:1b')
})

test('tool telemetry is reported in request log and adapter state (#195 AC-4)', async () => {
  const outcomes: Array<Record<string, unknown> | undefined> = []
  const tools = Array.from({ length: 140 }, (_, index) => ({
    name: `tool-${index}`,
    description: `tool ${index}`,
    parameters: { type: 'object', properties: {} },
  })) as never[]
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({ apiKey: 'k' }),
    resolveKey: async () => ({ key: 'k', source: 'test' }),
    fetchImpl: (async () => ndjson([
      '{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}',
    ])) as typeof fetch,
    recordRequest: (_provider, _model, _purpose, _account, _reason, outcome) => {
      outcomes.push(outcome as Record<string, unknown> | undefined)
    },
    ...paths(),
  })
  await collect(adapter.stream({ ...options, tools }))
  const outcome = outcomes.at(-1)
  assert.equal(outcome?.toolsTotal, 140)
  assert.equal(outcome?.toolsSent, 128)
  assert.equal(outcome?.toolsDroppedCount, 12)
  assert.equal((outcome?.toolsDroppedSample as string[] | undefined)?.length, 10)
  const state = adapter.toolBudget()
  assert.deepEqual(state, {
    toolsTotal: 140,
    toolsSent: 128,
    toolsDroppedCount: 12,
    toolsDroppedSample: (outcome?.toolsDroppedSample as string[]) ?? [],
  })
})

test('cloud 503 falls back to a fallbackOnly local Ollama backend (#193 AC-2)', async () => {
  const mock = await startMockOllama()
  try {
    await discoverLocalModels(mock.url, '')
    const urls: string[] = []
    const outcomes: Array<Record<string, unknown> | undefined> = []
    const cloud = { key: 'cloud-key', source: 'test', label: 'default' }
    const local = {
      key: '',
      source: 'local',
      label: 'local',
      kind: 'local' as const,
      apiBase: mock.url,
      fallbackOnly: true,
      identity: `local|${mock.url}`,
    }
    const adapter = new OllamaCloudAdapter({
      config: () => resolveConfig({
        apiKey: 'cloud-key',
        circuitBreakerEnabled: false,
        stickySession: false,
        accounts: [{ label: 'local', kind: 'local', apiBase: mock.url, fallbackOnly: true }],
      }),
      resolveKey: async () => cloud,
      resolveKeys: async () => [cloud, local],
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        urls.push(String(url))
        if (String(url).startsWith(mock.url)) return fetch(url, init)
        return new Response('{"error":"unavailable"}', { status: 503 })
      }) as typeof fetch,
      recordRequest: (_provider, _model, _purpose, _account, _reason, outcome) => {
        outcomes.push(outcome as Record<string, unknown> | undefined)
      },
      ...paths(),
    })
    const chunks = await collect(adapter.stream(options))
    const text = chunks
      .filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
      .map((chunk) => chunk.text)
      .join('')
    assert.match(text, /mock reply/)
    assert.equal(urls[0], 'https://ollama.com/api/chat')
    assert.equal(urls[1], `${mock.url}/api/chat`)
    const localRequest = mock.requests.find((entry) => entry.path === '/api/chat')
    assert.equal(localRequest?.headers.authorization, undefined)
    assert.equal((localRequest?.body as { model?: string } | undefined)?.model, 'gpt-oss:120b')
    assert.equal(outcomes.at(-1)?.local, true)
    assert.equal(outcomes.at(-1)?.ok, true)
  } finally {
    await mock.close()
  }
})
