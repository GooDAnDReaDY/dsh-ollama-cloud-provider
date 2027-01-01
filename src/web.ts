import { WebError, type WebFetchProvider, type WebFetchRequest, type WebFetchResult, type WebSearchProvider, type WebSearchRequest, type WebSearchResult, type WebSearchSource } from '@deepseek-ai/dsh-web'

import { createAttemptBudget } from './attempt.ts'
import { redactText, sanitizeUrl } from './sanitize.ts'

export const OLLAMA_WEB_PROVIDER_ID = 'ollama-cloud'
export const MAX_SEARCH_RESULTS = 10
export const MAX_FETCH_CHARS = 256 * 1024
export const WEB_TIMEOUT_MS = 15_000
export const WEB_SEARCH_CACHE_TTL_SEC = 600
export const WEB_FETCH_CACHE_TTL_SEC = 900
export const WEB_CACHE_MAX_ENTRIES = 100

export interface OllamaWebOptions {
  readonly baseURL: () => string
  readonly resolveApiKey: () => Promise<string | undefined>
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  /** Shared cache override in seconds; 0 disables caching. */
  readonly cacheTtlSec?: number | (() => number | undefined)
  /** Test seam for an exact cache TTL in milliseconds; 0 disables caching. */
  readonly cacheTtlMs?: number | (() => number)
}

export interface WebCacheCounters {
  webSearchCalls: number
  webFetchCalls: number
  webCacheHits: number
}

const counters: WebCacheCounters = { webSearchCalls: 0, webFetchCalls: 0, webCacheHits: 0 }

export function webCacheStats(): WebCacheCounters {
  return { ...counters }
}

export function clearWebCache(): void {
  for (const store of stores) {
    store.cache.clear()
    store.inflight.clear()
  }
  counters.webSearchCalls = 0
  counters.webFetchCalls = 0
  counters.webCacheHits = 0
}

export function webCacheSizes(): { search: number; fetch: number } {
  const out = { search: 0, fetch: 0 }
  for (const store of stores) {
    if (store.kind === 'search') out.search += store.cache.size()
    else out.fetch += store.cache.size()
  }
  return out
}

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

function cloneValue<T>(value: T): T {
  try {
    return structuredClone(value)
  } catch {
    return JSON.parse(JSON.stringify(value)) as T
  }
}

class BoundedTtlCache {
  private readonly entries = new Map<string, CacheEntry<unknown>>()

  constructor(private readonly maxEntries: number) {}

  get<T>(key: string, now: number): T | undefined {
    const hit = this.entries.get(key)
    if (hit === undefined) return undefined
    if (hit.expiresAt <= now) {
      this.entries.delete(key)
      return undefined
    }
    this.entries.delete(key)
    this.entries.set(key, hit)
    return cloneValue(hit.value as T)
  }

  set<T>(key: string, value: T, expiresAt: number, now: number): void {
    for (const [entryKey, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(entryKey)
    }
    if (this.entries.has(key)) this.entries.delete(key)
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    this.entries.set(key, { value: cloneValue(value), expiresAt })
  }

  size(): number {
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
  }
}

interface WebStore {
  readonly kind: 'search' | 'fetch'
  readonly cache: BoundedTtlCache
  readonly inflight: Map<string, Promise<unknown>>
}

const stores = new Set<WebStore>()

function createStore(kind: 'search' | 'fetch'): WebStore {
  const store: WebStore = {
    kind,
    cache: new BoundedTtlCache(WEB_CACHE_MAX_ENTRIES),
    inflight: new Map(),
  }
  stores.add(store)
  return store
}

function resolveCacheTtlMs(options: OllamaWebOptions, fallbackSec: number): number {
  const rawMs = typeof options.cacheTtlMs === 'function' ? options.cacheTtlMs() : options.cacheTtlMs
  if (rawMs !== undefined) {
    return Number.isFinite(rawMs) ? Math.max(0, Math.trunc(rawMs)) : fallbackSec * 1000
  }
  const rawSec = typeof options.cacheTtlSec === 'function' ? options.cacheTtlSec() : options.cacheTtlSec
  if (rawSec !== undefined) {
    if (!Number.isFinite(rawSec)) return fallbackSec * 1000
    return rawSec <= 0 ? 0 : Math.trunc(rawSec * 1000)
  }
  return fallbackSec * 1000
}

function freshRequested(request: unknown): boolean {
  return typeof request === 'object' && request !== null
    && (request as { fresh?: unknown }).fresh === true
}

async function cachedCall<T>(
  store: WebStore,
  kind: 'search' | 'fetch',
  key: string,
  ttlMs: number,
  fresh: boolean,
  load: () => Promise<T>,
): Promise<T> {
  if (kind === 'search') counters.webSearchCalls += 1
  else counters.webFetchCalls += 1
  const cache = store.cache
  const now = Date.now()
  if (!fresh && ttlMs > 0) {
    const hit = cache.get<T>(key, now)
    if (hit !== undefined) {
      counters.webCacheHits += 1
      return hit
    }
  }
  const inflightKey = `${kind}:${key}`
  let task: Promise<T>
  if (fresh) {
    task = load()
  } else {
    const existing = store.inflight.get(inflightKey) as Promise<T> | undefined
    if (existing !== undefined) {
      task = existing
    } else {
      const started = load()
      let tracked: Promise<T>
      tracked = started.finally(() => {
        if (store.inflight.get(inflightKey) === tracked) store.inflight.delete(inflightKey)
      })
      store.inflight.set(inflightKey, tracked)
      task = tracked
    }
  }
  const value = await task
  if (ttlMs > 0) cache.set(key, value, Date.now() + ttlMs, Date.now())
  return cloneValue(value)
}

interface SearchEntry {
  url?: unknown
  title?: unknown
  content?: unknown
}

export function decodeSearchResponse(body: unknown): WebSearchResult {
  const results = (body as { results?: unknown } | null)?.results
  if (!Array.isArray(results)) {
    throw new WebError('ollama-cloud web search answered without a "results" array', 'OLLAMA_WEB_BAD_REPLY')
  }
  const sources: WebSearchSource[] = []
  for (const entry of results) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as SearchEntry
    if (typeof record.url !== 'string' || record.url === '') continue
    sources.push({
      url: record.url,
      ...(typeof record.title === 'string' && record.title !== '' ? { title: record.title } : {}),
      ...(typeof record.content === 'string' && record.content !== '' ? { snippet: record.content } : {}),
    })
  }
  return {
    sources: sources.slice(0, MAX_SEARCH_RESULTS),
    truncated: sources.length > MAX_SEARCH_RESULTS,
  }
}

export function decodeFetchResponse(body: unknown): { content: string; truncated: boolean } {
  const content = (body as { content?: unknown } | null)?.content
  if (typeof content !== 'string') {
    throw new WebError('ollama-cloud web fetch answered without text "content"', 'OLLAMA_WEB_BAD_REPLY')
  }
  return content.length > MAX_FETCH_CHARS
    ? { content: content.slice(0, MAX_FETCH_CHARS), truncated: true }
    : { content, truncated: false }
}

function isRedirectFailure(error: unknown): boolean {
  let current: unknown = error
  while (current instanceof Error) {
    if (/redirect/i.test(current.message)) return true
    current = current.cause
  }
  return false
}

async function postOnce(
  options: OllamaWebOptions,
  url: string,
  payload: unknown,
  caller: AbortSignal | undefined,
): Promise<{ status: number; body: unknown }> {
  const apiKey = await options.resolveApiKey()
  if (apiKey === undefined) {
    throw new WebError(
      'ollama-cloud web capabilities need an API key; configure the credential reference through plugin settings',
      'OLLAMA_WEB_MISSING_CREDENTIAL',
    )
  }
  const fetchImpl = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? WEB_TIMEOUT_MS
  const safeUrl = sanitizeUrl(url)
  const budget = createAttemptBudget(timeoutMs, caller)
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(apiKey === '' ? {} : { authorization: `Bearer ${apiKey}` }),
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: budget.signal,
    })
  } catch (error) {
    budget.dispose()
    if (budget.callerAborted) {
      throw new WebError('ollama-cloud web request aborted by caller', 'ABORTED', { cause: error })
    }
    if (budget.timedOut) {
      throw new WebError(`ollama-cloud web request timed out after ${timeoutMs}ms`, 'OLLAMA_WEB_TIMEOUT', { cause: error })
    }
    if (isRedirectFailure(error)) {
      throw new WebError(`${safeUrl} attempted a redirect`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
    const detail = error instanceof Error && error.message !== '' ? `: ${redactText(error.message)}` : ''
    throw new WebError(`could not reach ${safeUrl}${detail}`, 'OLLAMA_WEB_TRANSPORT', { cause: error })
  }
  if (!response.ok) {
    budget.dispose()
    await response.body?.cancel()
    const hint = response.status === 401 || response.status === 403 ? '; check the API key' : ''
    throw new WebError(`${safeUrl} answered ${response.status}${hint}`, 'WEB_PROVIDER_ERROR')
  }
  try {
    return { status: response.status, body: await response.json() }
  } catch (error) {
    if (budget.callerAborted) {
      throw new WebError('ollama-cloud web request aborted by caller', 'ABORTED', { cause: error })
    }
    if (budget.timedOut) {
      throw new WebError(`ollama-cloud web request timed out after ${timeoutMs}ms`, 'OLLAMA_WEB_TIMEOUT', { cause: error })
    }
    throw new WebError(`${safeUrl} did not answer with JSON`, 'OLLAMA_WEB_BAD_REPLY', { cause: error })
  } finally {
    budget.dispose()
  }
}

async function postJson(
  options: OllamaWebOptions,
  suffix: string,
  payload: unknown,
  caller: AbortSignal | undefined,
): Promise<{ status: number; body: unknown }> {
  const base = options.baseURL().replace(/\/+$/, '')
  if (!URL.canParse(base)) {
    throw new WebError('ollama-cloud web capabilities need a valid API base URL', 'WEB_PROVIDER_ERROR')
  }
  const url = `${base}${suffix}`
  try {
    return await postOnce(options, url, payload, caller)
  } catch (error) {
    const retryable = error instanceof WebError
      && (error.code === 'OLLAMA_WEB_TIMEOUT' || error.code === 'OLLAMA_WEB_TRANSPORT')
    if (!retryable || caller?.aborted === true) throw error
  }
  return postOnce(options, url, payload, caller)
}

abstract class OllamaWebEndpoint {
  readonly id = OLLAMA_WEB_PROVIDER_ID

  constructor(protected readonly options: OllamaWebOptions) {}

  available(): boolean {
    return URL.canParse(this.options.baseURL())
  }
}

export class OllamaWebSearchProvider extends OllamaWebEndpoint implements WebSearchProvider {
  private readonly store = createStore('search')

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const maxResults = Math.min(request.maxResults ?? MAX_SEARCH_RESULTS, MAX_SEARCH_RESULTS)
    const normalizedQuery = request.query.trim().toLowerCase().replace(/\s+/g, ' ')
    const key = `${normalizedQuery}|${maxResults}`
    const ttlMs = resolveCacheTtlMs(this.options, WEB_SEARCH_CACHE_TTL_SEC)
    return cachedCall(this.store, 'search', key, ttlMs, freshRequested(request), async () => {
      const { body } = await postJson(
        this.options,
        '/api/web_search',
        { query: request.query, max_results: maxResults },
        signal,
      )
      return decodeSearchResponse(body)
    })
  }
}

export class OllamaWebFetchProvider extends OllamaWebEndpoint implements WebFetchProvider {
  private readonly store = createStore('fetch')

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    if (!URL.canParse(request.url)) {
      throw new WebError('invalid web fetch URL', 'INVALID_URL')
    }
    const parsed = new URL(request.url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new WebError('only http: and https: protocols are supported for web fetch', 'UNSUPPORTED_PROTOCOL')
    }
    const normalized = new URL(request.url)
    normalized.hash = ''
    const key = normalized.toString()
    const ttlMs = resolveCacheTtlMs(this.options, WEB_FETCH_CACHE_TTL_SEC)
    const cached = await cachedCall(
      this.store,
      'fetch',
      key,
      ttlMs,
      freshRequested(request),
      async () => {
        const { status, body } = await postJson(this.options, '/api/web_fetch', { url: request.url }, signal)
        const decoded = decodeFetchResponse(body)
        return {
          statusCode: status,
          body: { kind: 'text' as const, content: decoded.content },
          truncated: decoded.truncated,
        }
      },
    )
    return { url: request.url, ...cached }
  }
}
