import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { StreamChunk } from '@deepseek-ai/dsh-llm'

import { OllamaCloudAdapter } from '../src/adapter.ts'
import { resolveConfig } from '../src/config.ts'
import { discoverLocalModels } from '../src/discovery.ts'
import { startMockOllama } from './mock-ollama.ts'

test('mock Ollama serves tags, show, chat, web and records requests', async () => {
  const mock = await startMockOllama()
  try {
    const tags = await fetch(`${mock.url}/api/tags`).then((response) => response.json()) as {
      models: Array<{ name: string }>
    }
    assert.ok(tags.models.some((model) => model.name === 'gpt-oss:120b'))

    const show = await fetch(`${mock.url}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-oss:120b' }),
    }).then((response) => response.json()) as { model: string; capabilities: string[] }
    assert.equal(show.model, 'gpt-oss:120b')
    assert.ok(show.capabilities.includes('thinking'))

    const chat = await fetch(`${mock.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-oss:120b', messages: [] }),
    }).then((response) => response.text())
    assert.match(chat, /"done":true/)
    assert.match(chat, /"eval_count":3/)

    const search = await fetch(`${mock.url}/api/web_search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'q' }),
    }).then((response) => response.json()) as { results: Array<{ url?: string }> }
    assert.equal(search.results.filter((entry) => entry.url !== undefined).length, 2)

    const page = await fetch(`${mock.url}/api/web_fetch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com' }),
    }).then((response) => response.json()) as { content: string }
    assert.match(page.content, /Mock page/)

    assert.ok(mock.requests.some((entry) => entry.path === '/api/chat'))
    assert.ok(mock.requests.some((entry) => entry.path === '/api/web_search'))
  } finally {
    await mock.close()
  }
})

test('keyless local Ollama backend discovers and streams via native transport (#193 AC-1)', async () => {
  const mock = await startMockOllama()
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ollama-local-'))
  try {
    const discovery = await discoverLocalModels(mock.url, '')
    assert.ok(discovery.models.includes('gpt-oss:120b'))
    const outcomes: Array<Record<string, unknown> | undefined> = []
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
      // The mock server is loopback; use the real fetch for the local endpoint.
      fetchImpl: fetch,
      recordRequest: (_provider, _model, _purpose, _account, _reason, outcome) => {
        outcomes.push(outcome as Record<string, unknown> | undefined)
      },
      cooldownPath: join(directory, 'cooldowns.json'),
      stickyPath: join(directory, 'sticky.json'),
    })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'ollama-cloud',
      model: 'local/gpt-oss:120b',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      chunks.push(chunk)
    }
    const text = chunks
      .filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
      .map((chunk) => chunk.text)
      .join('')
    assert.match(text, /mock reply/)
    const chat = mock.requests.find((entry) => entry.path === '/api/chat')
    assert.equal(chat?.headers.authorization, undefined)
    assert.equal((chat?.body as { model?: string } | undefined)?.model, 'gpt-oss:120b')
    assert.equal(outcomes.at(-1)?.local, true)
    assert.equal(outcomes.at(-1)?.ok, true)
  } finally {
    await mock.close()
  }
})
