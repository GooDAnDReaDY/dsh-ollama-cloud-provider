import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

import { OllamaCloudAdapter } from '../src/adapter.ts'
import { resolveConfig } from '../src/config.ts'
import {
  AccountHealthTracker,
  COLD_START_SCORE,
  HEALTH_WINDOW_MAX_SAMPLES,
  STICKY_DEGRADE_THRESHOLD,
  matchFallbackChain,
  scoreAccount,
} from '../src/routing.ts'

function paths(): { cooldownPath: string; stickyPath: string } {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ollama-routing-'))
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

test('scoreAccount prefers the faster, healthier account (AC-1)', () => {
  const now = 1_000_000
  const sick = scoreAccount({ errorRate: 0.4, ttftMs: 4000 }, now)
  const healthy = scoreAccount({ errorRate: 0, ttftMs: 400 }, now)
  assert.ok(healthy > sick)
  assert.equal(healthy, 100)
  assert.ok(sick < STICKY_DEGRADE_THRESHOLD)
})

test('cold start is neutral and participates on a par with healthy accounts (AC-2)', () => {
  const now = 1_000_000
  const tracker = new AccountHealthTracker()
  tracker.record('B', { at: now - 1000, ok: true, ttftMs: 300 })
  assert.equal(tracker.score('B', now), COLD_START_SCORE)
  assert.equal(tracker.score('C', now), COLD_START_SCORE)
  assert.equal(scoreAccount({}, now), COLD_START_SCORE)
})

test('error penalty decays over time so a recovered account returns (R-4)', () => {
  const now = 2_000_000
  const samples = [
    { at: now - 10_000, ok: false },
    { at: now - 9_000, ok: false },
    { at: now - 8_000, ok: true, ttftMs: 400 },
  ]
  const current = scoreAccount({ samples }, now)
  const later = scoreAccount({ samples }, now + 10 * 60_000)
  const expired = scoreAccount({ samples }, now + 20 * 60_000)
  assert.ok(later > current)
  assert.equal(expired, COLD_START_SCORE)
})

test('health window is bounded in memory for 10,000 requests (AC-5)', () => {
  const tracker = new AccountHealthTracker()
  const now = 5_000_000
  for (let index = 0; index < 10_000; index += 1) {
    tracker.record('A', { at: now + index, ok: index % 2 === 0, ttftMs: 500 })
  }
  const snapshot = tracker.snapshot('A', now + 10_000)
  assert.ok(snapshot.samples <= HEALTH_WINDOW_MAX_SAMPLES)
  assert.ok(Number.isFinite(snapshot.score))
})

test('fallback chains match enabled globs and skip the model itself', () => {
  const chains = [
    { pattern: 'qwen3*', fallbacks: ['deepseek-v3.2'], enabled: false },
    { pattern: 'qwen*', fallbacks: ['deepseek-v3.2', 'Qwen3-Coder', 'qwen3-coder'] },
  ]
  assert.deepEqual(matchFallbackChain('qwen3-coder', chains), ['deepseek-v3.2'])
  assert.deepEqual(matchFallbackChain('llama3', chains), [])
})

test('fallback chain config normalizes patterns, dedupes and keeps enabled flag', () => {
  const config = resolveConfig({
    apiKey: 'k',
    fallbackChains: [
      { pattern: ' qwen* ', fallbacks: [' a ', 'a', '', 'b'], enabled: false },
      { pattern: '', fallbacks: ['x'] },
      { pattern: 'x*', fallbacks: [] },
    ],
  })
  assert.deepEqual(config.fallbackChains, [{ pattern: 'qwen*', fallbacks: ['a', 'b'], enabled: false }])
})

test('ordered strategy keeps configured account order while adaptive prefers the healthy account (AC-1, AC-4)', async () => {
  async function authsFor(strategy?: 'ordered' | 'adaptive'): Promise<string[]> {
    let clock = 1000
    const auths: string[] = []
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      auths.push(auth)
      if (auth === 'Bearer key-a') clock += 5000
      return ndjson(['{"message":{"content":"ok"},"done":true,"done_reason":"stop"}'])
    }) as typeof fetch
    const adapter = new OllamaCloudAdapter({
      config: () => resolveConfig({
        apiKey: 'k',
        stickySession: false,
        ...(strategy === undefined ? {} : { routingStrategy: strategy }),
      }),
      resolveKey: async () => ({ key: 'key-a', source: 'test', label: 'A' }),
      resolveKeys: async () => [
        { key: 'key-a', source: 'test', label: 'A' },
        { key: 'key-b', source: 'test', label: 'B' },
      ],
      fetchImpl,
      now: () => clock,
      ...paths(),
    })
    await collect(adapter.stream(options))
    await collect(adapter.stream(options))
    return auths
  }

  assert.deepEqual(await authsFor(undefined), ['Bearer key-a', 'Bearer key-a'])
  assert.deepEqual(await authsFor('ordered'), ['Bearer key-a', 'Bearer key-a'])
  assert.deepEqual(await authsFor('adaptive'), ['Bearer key-a', 'Bearer key-b'])
})

test('explicit account rules keep priority under adaptive routing (AC-3)', async () => {
  const auths: string[] = []
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    auths.push(new Headers(init?.headers).get('authorization') ?? '')
    return ndjson(['{"message":{"content":"ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      stickySession: false,
      routingStrategy: 'adaptive',
      modelAccountRules: [{ pattern: 'deepseek*', account: 'A' }],
    }),
    resolveKey: async () => ({ key: 'key-a', source: 'test', label: 'A' }),
    resolveKeys: async () => [
      { key: 'key-b', source: 'test', label: 'B' },
      { key: 'key-a', source: 'test', label: 'A' },
    ],
    fetchImpl,
    ...paths(),
  })
  await collect(adapter.stream({ ...options, model: 'deepseek-v4.1-flash' }))
  assert.deepEqual(auths, ['Bearer key-a'])
})

test('a stale account rule does not disable adaptive routing (#225)', async () => {
  let clock = 1000
  const auths: string[] = []
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization') ?? ''
    auths.push(auth)
    if (auth === 'Bearer key-a') clock += 5000
    return ndjson(['{"message":{"content":"ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      stickySession: false,
      routingStrategy: 'adaptive',
      modelAccountRules: [{ pattern: 'gpt-oss*', account: 'missing' }],
    }),
    resolveKey: async () => ({ key: 'key-a', source: 'test', label: 'A' }),
    resolveKeys: async () => [
      { key: 'key-a', source: 'test', label: 'A' },
      { key: 'key-b', source: 'test', label: 'B' },
    ],
    fetchImpl,
    now: () => clock,
    ...paths(),
  })
  await collect(adapter.stream(options))
  await collect(adapter.stream(options))
  assert.deepEqual(auths, ['Bearer key-a', 'Bearer key-b'])
})

test('a stale account rule does not disable a healthy sticky session (#225)', async () => {
  let clock = 1000
  let calls = 0
  const auths: string[] = []
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization') ?? ''
    auths.push(auth)
    if (auth === 'Bearer key-a') clock += 5000
    return ndjson(['{"message":{"content":"ok"},"done":true,"done_reason":"stop"}'])
  }) as typeof fetch
  const adapter = new OllamaCloudAdapter({
    config: () => resolveConfig({
      apiKey: 'k',
      stickySession: true,
      routingStrategy: 'adaptive',
      modelAccountRules: [{ pattern: 'gpt-oss*', account: 'missing' }],
    }),
    resolveKey: async () => ({ key: 'key-a', source: 'test', label: 'A' }),
    resolveKeys: async () => {
      calls += 1
      return calls === 1
        ? [
            { key: 'key-a', source: 'test', label: 'A' },
            { key: 'key-b', source: 'test', label: 'B' },
          ]
        : [
            { key: 'key-b', source: 'test', label: 'B' },
            { key: 'key-a', source: 'test', label: 'A' },
          ]
    },
    fetchImpl,
    now: () => clock,
    ...paths(),
  })
  const sessionId = 'stale-rule-session' as never
  await collect(adapter.stream({ ...options, sessionId }))
  await collect(adapter.stream({ ...options, sessionId }))
  assert.deepEqual(auths, ['Bearer key-a', 'Bearer key-a'])
})
