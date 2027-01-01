import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { clearCatalogCache, effectiveModel, refreshCatalog } from '../src/catalog.ts'
import { resolveConfig } from '../src/config.ts'
import { DiscoveryError, discoverLocalModels, discoverModels } from '../src/discovery.ts'
import { startMockOllama } from './mock-ollama.ts'

test('discovers models from an unsaved endpoint without a key', async () => {
  const mock = await startMockOllama()
  try {
    const result = await discoverModels(mock.url, '', fetch, { allowPrivate: true })
    assert.deepEqual(result.models, ['gpt-oss:120b', 'llama3.2:3b'])
    assert.equal(mock.requests.some((entry) => entry.headers.authorization !== undefined), false)
  } finally {
    await mock.close()
  }
})

test('uses a one-shot key for a protected endpoint and never leaks it', async () => {
  const mock = await startMockOllama({ requireAuth: true, apiKey: 'one-shot-secret' })
  try {
    await assert.rejects(discoverModels(mock.url, '', fetch, { allowPrivate: true }), (error: unknown) => {
      assert.ok(error instanceof DiscoveryError)
      assert.equal(error.status, 401)
      assert.equal(error.message.includes('one-shot-secret'), false)
      return true
    })
    const result = await discoverModels(mock.url, 'one-shot-secret', fetch, { allowPrivate: true })
    assert.equal(result.models.length, 2)
    assert.equal(JSON.stringify(result).includes('one-shot-secret'), false)
    const request = mock.requests.filter((entry) => entry.path === '/v1/models').at(-1)
    assert.equal(request?.headers.authorization, 'Bearer one-shot-secret')
  } finally {
    await mock.close()
  }
})

test('rejects an invalid endpoint before any request', async () => {
  await assert.rejects(discoverModels('file:///etc/passwd', ''), /http/)
  await assert.rejects(discoverModels('http://user:secret@example.com', ''), /credentials/)
  await assert.rejects(discoverModels('not a url', ''), /invalid endpoint/)
  await assert.rejects(discoverModels('https://127.0.0.1:11434', ''), /private endpoint/)
  await assert.rejects(discoverModels('http://example.com', ''), /https/)
})

test('local discovery rejects metadata, link-local and credential URLs (#193 AC-3)', async () => {
  for (const url of [
    'http://169.254.169.254/latest/meta-data',
    'http://[::ffff:169.254.169.254]/latest/meta-data',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://user:pass@127.0.0.1:11434',
    'file:///etc/passwd',
  ]) {
    await assert.rejects(discoverLocalModels(url, ''), (error: unknown) => {
      assert.ok(error instanceof DiscoveryError)
      return true
    })
  }
})

test('catalog discovery resolves credential-backed keys for local backends (#245)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ollama-local-key-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const config = resolveConfig({
      apiKey: 'cloud-key',
      apiBase: 'https://cloud-local-key.example',
      accounts: [{
        label: 'Local',
        kind: 'local',
        apiBase: 'http://127.0.0.1:11434',
        apiKeyEnv: 'OLLAMA_LOCAL_KEY',
      }],
    })
    let localAuthorization = ''
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const href = String(input)
      if (href.startsWith('http://127.0.0.1:11434')) {
        localAuthorization = new Headers(init?.headers).get('authorization') ?? ''
        return new Response(JSON.stringify({ models: [{ name: 'llama3:8b' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      const body = href.includes('/api/tags')
        ? { models: [] }
        : {
            models: [{
              slug: 'cloud:1b',
              display_name: 'Cloud',
              context_window: 8192,
              visibility: 'list',
              supported_in_api: true,
            }],
          }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    clearCatalogCache()
    const ids = await refreshCatalog(config, fakeFetch, true, async (account) => {
      assert.equal(account.label, 'Local')
      assert.equal(account.apiBase, 'http://127.0.0.1:11434')
      return 'local-secret'
    })
    assert.equal(localAuthorization, 'Bearer local-secret')
    assert.ok(ids.includes('local/llama3:8b'))
    assert.ok(ids.includes('cloud:1b'))
  } finally {
    clearCatalogCache()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    })
  }
})

test('stale local model metadata is purged when local discovery changes (#247)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ollama-local-stale-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const config = resolveConfig({
      apiKey: 'k',
      apiBase: 'https://cloud-stale.example',
      accounts: [{ label: 'local', kind: 'local', apiBase: 'http://127.0.0.1:11434' }],
    })
    let localModels = ['model-a']
    const fakeFetch = (async (input: string | URL | Request) => {
      const href = String(input)
      if (href.startsWith('http://127.0.0.1:11434')) {
        return new Response(JSON.stringify({
          models: localModels.map((name) => ({ name })),
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      const body = href.includes('/api/tags')
        ? { models: [] }
        : {
            models: [{
              slug: 'cloud:1b',
              display_name: 'Cloud',
              context_window: 8192,
              visibility: 'list',
              supported_in_api: true,
            }],
          }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    clearCatalogCache()
    await refreshCatalog(config, fakeFetch, true)
    assert.equal(effectiveModel('local/model-a', config).name, 'model-a')
    localModels = ['model-b']
    const ids = await refreshCatalog(config, fakeFetch, true)
    assert.ok(ids.includes('local/model-b'))
    assert.equal(ids.includes('local/model-a'), false)
    assert.equal(effectiveModel('local/model-a', config).name, 'local/model-a')
    assert.equal(effectiveModel('local/model-b', config).name, 'model-b')
  } finally {
    clearCatalogCache()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    })
  }
})

test('an unavailable local backend degrades quickly while cloud catalog works (#193 AC-4)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ollama-local-degrade-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const config = resolveConfig({
      apiKey: 'k',
      apiBase: 'https://cloud-degrade.example',
      accounts: [{ label: 'local', kind: 'local', apiBase: 'http://127.0.0.1:1' }],
    })
    const fakeFetch = (async (input: string | URL | Request) => {
      const href = String(input)
      if (href.includes('127.0.0.1:1')) {
        const error = new Error('connect ECONNREFUSED 127.0.0.1:1') as Error & { code?: string }
        error.code = 'ECONNREFUSED'
        throw error
      }
      const body = href.includes('/api/tags')
        ? { models: [] }
        : {
            models: [{
              slug: 'cloud:1b',
              display_name: 'Cloud',
              context_window: 8192,
              visibility: 'list',
              supported_in_api: true,
            }],
          }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    clearCatalogCache()
    const started = Date.now()
    const ids = await refreshCatalog(config, fakeFetch, true)
    assert.ok(Date.now() - started < 2_000)
    assert.ok(ids.includes('cloud:1b'))
    assert.equal(ids.some((id) => id.startsWith('local/')), false)
  } finally {
    clearCatalogCache()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    })
  }
})
