import assert from 'node:assert/strict'
import test from 'node:test'

import { WebError } from '@deepseek-ai/dsh-web'

import {
  clearWebCache,
  decodeFetchResponse,
  decodeSearchResponse,
  MAX_FETCH_CHARS,
  MAX_SEARCH_RESULTS,
  OllamaWebFetchProvider,
  OllamaWebSearchProvider,
  WEB_CACHE_MAX_ENTRIES,
  webCacheSizes,
  webCacheStats,
} from '../src/web.ts'
import { startMockOllama } from './mock-ollama.ts'

test('decodes search sources and drops entries without a URL', () => {
  const result = decodeSearchResponse({
    results: [
      { url: 'https://a.example/x', title: 'A', content: 'snippet a' },
      { title: 'no url' },
      { url: '', content: 'empty url' },
      { url: 'https://b.example/y', content: 'snippet b' },
    ],
  })
  assert.deepEqual(result, {
    sources: [
      { url: 'https://a.example/x', title: 'A', snippet: 'snippet a' },
      { url: 'https://b.example/y', snippet: 'snippet b' },
    ],
    truncated: false,
  })
  assert.throws(() => decodeSearchResponse({ nope: true }), /results/)
  assert.deepEqual(decodeFetchResponse({ content: '# title\n\nbody' }), {
    content: '# title\n\nbody',
    truncated: false,
  })
  const large = decodeFetchResponse({ content: 'x'.repeat(MAX_FETCH_CHARS + 1) })
  assert.equal(large.truncated, true)
  assert.equal(large.content.length, MAX_FETCH_CHARS)
})

test('web providers call the mock Ollama endpoints with bounded results', async () => {
  const mock = await startMockOllama()
  try {
    const options = {
      baseURL: () => mock.url,
      resolveApiKey: async () => 'test-key',
    }
    const search = new OllamaWebSearchProvider(options)
    const fetchProvider = new OllamaWebFetchProvider(options)

    const result = await search.search({ query: 'ollama', maxResults: 50 })
    assert.equal(result.sources.length, 2)
    const searchRequest = mock.requests.find((entry) => entry.path === '/api/web_search')
    assert.deepEqual(searchRequest?.body, { query: 'ollama', max_results: MAX_SEARCH_RESULTS })

    const page = await fetchProvider.fetch({ url: 'https://example.com/page' })
    assert.deepEqual(page, {
      url: 'https://example.com/page',
      statusCode: 200,
      body: { kind: 'text', content: '# Mock page\n\nFetched body.' },
      truncated: false,
    })
  } finally {
    await mock.close()
  }
})

test('web providers fail closed without a key and with redirects/HTTP errors', async () => {
  const noKey = new OllamaWebSearchProvider({
    baseURL: () => 'https://ollama.com',
    resolveApiKey: async () => undefined,
  })
  await assert.rejects(noKey.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'OLLAMA_WEB_MISSING_CREDENTIAL')
    return true
  })

  const redirect = new OllamaWebSearchProvider({
    baseURL: () => 'https://ollama.com',
    resolveApiKey: async () => 'k',
    fetch: async () => { throw new TypeError('redirect mode is error') },
  })
  await assert.rejects(redirect.search({ query: 'q' }), /redirect/i)

  const httpError = new OllamaWebSearchProvider({
    baseURL: () => 'https://ollama.com',
    resolveApiKey: async () => 'k',
    fetch: async () => new Response(JSON.stringify({ error: 'nope' }), { status: 401 }),
  })
  await assert.rejects(httpError.search({ query: 'q' }), /401/)
})

test('web providers retry one pre-response transport failure', async () => {
  let calls = 0
  const provider = new OllamaWebSearchProvider({
    baseURL: () => 'https://ollama.com',
    resolveApiKey: async () => 'k',
    fetch: async () => {
      calls += 1
      if (calls === 1) throw new TypeError('fetch failed')
      return new Response(JSON.stringify({ results: [{ url: 'https://a.example' }] }), { status: 200 })
    },
  })
  const result = await provider.search({ query: 'q' })
  assert.equal(calls, 2)
  assert.equal(result.sources[0]?.url, 'https://a.example')
})

test('web provider availability only checks the configured URL', () => {
  const provider = new OllamaWebSearchProvider({
    baseURL: () => 'not a url',
    resolveApiKey: async () => 'k',
  })
  assert.equal(provider.available(), false)
  assert.equal(provider.id, 'ollama-cloud')
})

test('web fetch provider rejects non-HTTP URLs and unparseable URLs (#115)', async () => {
  const provider = new OllamaWebFetchProvider({
    baseURL: () => 'https://ollama.com',
    resolveApiKey: async () => 'k',
  })
  await assert.rejects(
    provider.fetch({ url: 'file:///etc/passwd' }),
    (error: unknown) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'UNSUPPORTED_PROTOCOL')
      return true
    },
  )
  await assert.rejects(
    provider.fetch({ url: 'ftp://ftp.example/file.txt' }),
    (error: unknown) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'UNSUPPORTED_PROTOCOL')
      return true
    },
  )
  await assert.rejects(
    provider.fetch({ url: 'not-a-valid-url' }),
    (error: unknown) => {
      assert.ok(error instanceof WebError)
      assert.equal(error.code, 'INVALID_URL')
      return true
    },
  )
})

test('search decoder caps returned sources at MAX_SEARCH_RESULTS', () => {
  const results = Array.from({ length: MAX_SEARCH_RESULTS + 3 }, (_, index) => ({
    url: `https://e${index}.example`, title: `T${index}`,
  }))
  const decoded = decodeSearchResponse({ results })
  assert.equal(decoded.sources.length, MAX_SEARCH_RESULTS)
  assert.equal(decoded.truncated, true)
  const exact = decodeSearchResponse({ results: results.slice(0, MAX_SEARCH_RESULTS) })
  assert.equal(exact.sources.length, MAX_SEARCH_RESULTS)
  assert.equal(exact.truncated, false)
})

test('search request always sends max_results bounded to MAX_SEARCH_RESULTS', async () => {
  let body: unknown
  const provider = new OllamaWebSearchProvider({
    baseURL: () => 'https://ollama.com',
    resolveApiKey: async () => 'k',
    fetch: async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ results: [] }), { status: 200 })
    },
  })
  await provider.search({ query: 'q' })
  assert.deepEqual(body, { query: 'q', max_results: MAX_SEARCH_RESULTS })
})

test('web cache serves repeated searches within TTL and fresh bypasses it (#199 AC-1, R-3)', async () => {
  clearWebCache()
  let calls = 0
  const provider = new OllamaWebSearchProvider({
    baseURL: () => 'https://ollama.com',
    resolveApiKey: async () => 'k',
    fetch: async () => {
      calls += 1
      return new Response(JSON.stringify({
        results: [{ url: `https://example.com/${calls}`, title: 'A', content: 'body' }],
      }), { status: 200 })
    },
  })
  const first = await provider.search({ query: 'Ollama  API', maxResults: 5 })
  const second = await provider.search({ query: 'ollama api', maxResults: 5 })
  assert.equal(calls, 1)
  assert.deepEqual(second, first)
  assert.deepEqual(webCacheStats(), { webSearchCalls: 2, webFetchCalls: 0, webCacheHits: 1 })

  const fresh = await provider.search({ query: 'ollama api', maxResults: 5, fresh: true } as never)
  assert.equal(calls, 2)
  assert.notDeepEqual(fresh, first)
  assert.equal(webCacheStats().webCacheHits, 1)
  clearWebCache()
})

test('single-flight shares one upstream fetch between concurrent callers (#199 AC-2)', async () => {
  clearWebCache()
  let calls = 0
  const provider = new OllamaWebFetchProvider({
    baseURL: () => 'https://ollama.com',
    resolveApiKey: async () => 'k',
    fetch: async () => {
      calls += 1
      await new Promise((resolve) => setTimeout(resolve, 15))
      return new Response(JSON.stringify({ content: 'shared body' }), { status: 200 })
    },
  })
  const [left, right] = await Promise.all([
    provider.fetch({ url: 'https://example.com/page' }),
    provider.fetch({ url: 'https://example.com/page#section' }),
  ])
  assert.equal(calls, 1)
  assert.equal(left.body.content, 'shared body')
  assert.equal(right.body.content, 'shared body')
  assert.equal(left.url, 'https://example.com/page')
  assert.equal(right.url, 'https://example.com/page#section')
  assert.equal(webCacheStats().webFetchCalls, 2)
  clearWebCache()
})

test('errors and invalid URLs are never cached (#199 AC-3)', async () => {
  clearWebCache()
  let calls = 0
  const provider = new OllamaWebFetchProvider({
    baseURL: () => 'https://ollama.com',
    resolveApiKey: async () => 'k',
    fetch: async () => {
      calls += 1
      if (calls === 1) return new Response('{}', { status: 503 })
      return new Response(JSON.stringify({ content: 'ok' }), { status: 200 })
    },
  })
  await assert.rejects(provider.fetch({ url: 'https://example.com/retry' }), /503/)
  const ok = await provider.fetch({ url: 'https://example.com/retry' })
  assert.equal(calls, 2)
  assert.equal(ok.body.content, 'ok')
  await assert.rejects(provider.fetch({ url: 'file:///etc/passwd' }), /protocol/)
  await assert.rejects(provider.fetch({ url: 'file:///etc/passwd' }), /protocol/)
  assert.equal(calls, 2)
  clearWebCache()
})

test('web cache stays bounded and evicts the oldest entries (#199 AC-4)', async () => {
  clearWebCache()
  let calls = 0
  const provider = new OllamaWebSearchProvider({
    baseURL: () => 'https://ollama.com',
    resolveApiKey: async () => 'k',
    fetch: async () => {
      calls += 1
      return new Response(JSON.stringify({ results: [] }), { status: 200 })
    },
  })
  for (let index = 0; index < 250; index += 1) {
    await provider.search({ query: `query-${index}`, maxResults: 5 })
  }
  assert.equal(calls, 250)
  assert.ok(webCacheSizes().search <= WEB_CACHE_MAX_ENTRIES)
  assert.equal(webCacheSizes().search, WEB_CACHE_MAX_ENTRIES)
  await provider.search({ query: 'query-0', maxResults: 5 })
  assert.equal(calls, 251, 'the oldest entry was evicted')
  clearWebCache()
})
