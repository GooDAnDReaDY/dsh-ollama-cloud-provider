import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

import { OllamaCloudAdapter } from '../src/adapter.ts'
import { resolveConfig } from '../src/config.ts'
import { flushRequestLog, recordRequest } from '../src/request-log.ts'
import { applyRoutes, localVerificationOrigin } from '../src/routes.ts'

function fakeRes(): {
  statusCode: number
  setHeader: (key: string, value: string) => void
  end: (value: string) => void
  body: () => string
} {
  let status = 0
  let body = ''
  const headers: Record<string, string> = {}
  return {
    get statusCode() { return status },
    set statusCode(value: number) { status = value },
    setHeader(key: string, value: string) { headers[key] = value },
    end(value: string) { body = value },
    body: () => body,
  }
}

function postJson(value: unknown): unknown {
  const payload = Buffer.from(JSON.stringify(value))
  return {
    method: 'POST',
    headers: {
      host: '127.0.0.1:3080',
      origin: 'http://127.0.0.1:3080',
      'content-type': 'application/json',
    },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      yield payload
    },
  }
}

test('state route serves the catalog and write routes enforce JSON', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const written: Array<{ ref: unknown; key: string }> = []
  const cleared: unknown[] = []
  const credentials = {
    describe: async () => ({ configured: false, writable: true }),
    set: async (ref: unknown, key: string) => { written.push({ ref, key }) },
    unset: async (ref: unknown) => { cleared.push(ref) },
  }
  const ctx = {
    get: (name: string) => name === 'credentials' ? credentials : undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  const config = resolveConfig({
    apiKey: 'k',
    accounts: [{ label: 'second', apiKeyEnv: 'OLLAMA_API_KEY_2' }],
  })
  let seen: GenerateOptions | undefined
  const adapter = {
    listModels: async () => [{
      provider: 'ollama-cloud',
      id: 'gpt-oss:120b',
      name: 'gpt-oss:120b',
      description: 'native',
      inputModalities: ['text'],
    }],
    accountHealth: () => undefined,
    routingTrace: () => [],
    stream: async function* (options: GenerateOptions): AsyncGenerator<StreamChunk> {
      seen = options
      yield { type: 'reasoning-delta', index: 0, text: 'thinking-only' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const pool = {
    resolveAll: async () => [],
    resolve: async () => { throw new Error('missing') },
  }
  const usage = {
    read: async () => undefined,
    usage: async () => undefined,
    clear: () => {},
  }
  applyRoutes(ctx, web, { config: () => config, adapter, pool, usage, verifyHost: async () => true } as never)

  const stateRoute = routes.get('/dsh-ollama/state')
  assert.ok(stateRoute !== undefined)
  const res = fakeRes()
  await stateRoute({ method: 'GET', headers: { host: '127.0.0.1:3080' }, url: '/' }, res)
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body()) as { models: Array<{ id: string }>; key: { configured: boolean } }
  assert.equal(body.models.length, 1)
  assert.equal(body.models[0]?.id, 'gpt-oss:120b')
  assert.equal(body.key.configured, false)

  const configRoute = routes.get('/dsh-ollama/config')
  assert.ok(configRoute !== undefined)
  const denied = fakeRes()
  await configRoute({
    method: 'POST',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
  }, denied)
  assert.equal(denied.statusCode, 403)

  const sameOrigin = fakeRes()
  await configRoute({
    method: 'POST',
    headers: {
      host: '127.0.0.1:3080',
      origin: 'http://127.0.0.1:3080',
      'content-type': 'text/plain',
    },
    socket: { remoteAddress: '127.0.0.1' },
  }, sameOrigin)
  assert.equal(sameOrigin.statusCode, 415)

  const keyRoute = routes.get('/dsh-ollama/key')
  assert.ok(keyRoute !== undefined)
  const foreign = fakeRes()
  await keyRoute(postJson({ ref: 'OPENCODE_API_KEY', key: 'x' }), foreign)
  assert.equal(foreign.statusCode, 400)
  assert.equal(written.length, 0)

  const own = fakeRes()
  await keyRoute(postJson({ ref: 'OLLAMA_API_KEY_2', key: 'x' }), own)
  assert.equal(own.statusCode, 200)
  assert.equal(written.length, 1)

  const clearRoute = routes.get('/dsh-ollama/key/clear')
  assert.ok(clearRoute !== undefined)
  const foreignClear = fakeRes()
  await clearRoute(postJson({ ref: 'CLINEBOT_API_KEY' }), foreignClear)
  assert.equal(foreignClear.statusCode, 400)
  assert.equal(cleared.length, 0)

  const testRoute = routes.get('/dsh-ollama/test')
  assert.ok(testRoute !== undefined)
  const testRes = fakeRes()
  await testRoute(postJson({ model: 'gpt-oss:120b' }), testRes)
  assert.equal(testRes.statusCode, 200)
  const testBody = JSON.parse(testRes.body()) as { text: string }
  assert.equal(testBody.text, 'thinking-only')
  assert.equal(String(seen?.reasoningEffort), 'off')
  assert.equal(seen?.maxTokens, 64)
})

test('credential writes stay inside the plugin namespace', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const mutations: Array<Array<{ path: string[]; value?: unknown }>> = []
  const written: Array<{ ref: unknown; key: string }> = []
  const settings = {
    writable: true,
    describe: () => [],
    mutate: async (_ns: string, ops: Array<{ path: string[]; value?: unknown }>) => { mutations.push(ops) },
  }
  const credentials = {
    describe: async () => ({ configured: false, writable: true }),
    set: async (ref: unknown, key: string) => { written.push({ ref, key }) },
    unset: async () => {},
  }
  const ctx = {
    get: (name: string) => name === 'settings' ? settings : name === 'credentials' ? credentials : undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  let config = resolveConfig({ apiKey: 'k' })
  const adapter = {
    listModels: async () => [],
    accountHealth: () => undefined,
    routingTrace: () => [],
    stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } },
  }
  const pool = { resolveAll: async () => [], resolve: async () => { throw new Error('missing') } }
  const usage = { read: async () => undefined, usage: async () => undefined, clear: () => {} }
  applyRoutes(ctx, web, { config: () => config, adapter, pool, usage, verifyHost: async () => true } as never)

  const configRoute = routes.get('/dsh-ollama/config')
  const keyRoute = routes.get('/dsh-ollama/key')
  assert.ok(configRoute !== undefined && keyRoute !== undefined)

  const foreignConfig = fakeRes()
  await configRoute(postJson({ apiKeyEnv: 'OTHER_PLUGIN_API_KEY' }), foreignConfig)
  assert.equal(foreignConfig.statusCode, 400)
  assert.equal(mutations.length, 0)

  const foreignAccount = fakeRes()
  await configRoute(postJson({ accounts: [{ label: 'x', apiKeyEnv: 'OTHER_PLUGIN_API_KEY' }] }), foreignAccount)
  assert.equal(foreignAccount.statusCode, 400)
  assert.equal(mutations.length, 0)

  const foreignKey = fakeRes()
  await keyRoute(postJson({ ref: 'OTHER_PLUGIN_API_KEY', key: 'x' }), foreignKey)
  assert.equal(foreignKey.statusCode, 400)
  assert.equal(written.length, 0)

  const ownConfig = fakeRes()
  await configRoute(postJson({ apiKeyEnv: 'OLLAMA_CUSTOM' }), ownConfig)
  assert.equal(ownConfig.statusCode, 200)
  assert.equal(mutations.length, 1)
  config = resolveConfig({ apiKey: 'k', apiKeyEnv: 'OLLAMA_CUSTOM' })

  const ownKey = fakeRes()
  await keyRoute(postJson({ ref: 'OLLAMA_CUSTOM', key: 'x' }), ownKey)
  assert.equal(ownKey.statusCode, 200)
  assert.equal(written.length, 1)

  const unconfiguredKey = fakeRes()
  await keyRoute(postJson({ ref: 'OLLAMA_UNCONFIGURED', key: 'x' }), unconfiguredKey)
  assert.equal(unconfiguredKey.statusCode, 400)
  assert.equal(written.length, 1)
})

test('host verification uses the local socket, never the request Host', () => {
  assert.equal(localVerificationOrigin({ socket: { localPort: 3080 } } as never), 'http://127.0.0.1:3080')
  assert.equal(
    localVerificationOrigin({ socket: { localPort: 3443, encrypted: true } } as never),
    'https://127.0.0.1:3443',
  )
  assert.equal(localVerificationOrigin({ socket: {} } as never), undefined)
})

test('write routes require a same-origin source and a loopback socket', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const ctx = {
    get: () => undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  const config = resolveConfig({ apiKey: 'k' })
  const adapter = {
    listModels: async () => [],
    accountHealth: () => undefined,
    routingTrace: () => [],
    stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } },
  }
  const pool = {
    resolveAll: async () => [],
    resolve: async () => { throw new Error('missing') },
  }
  const usage = { read: async () => undefined, usage: async () => undefined, clear: () => {} }
  applyRoutes(ctx, web, {
    config: () => config,
    adapter,
    pool,
    usage,
    verifyDesktop: async (req: { headers?: { cookie?: string } }) =>
      req.headers?.cookie === 'dsh-auth-abc=v1.token' || req.headers?.cookie === 'dsh-desktop-session=valid-desktop',
  } as never)

  const write = routes.get('/dsh-ollama/config')
  const read = routes.get('/dsh-ollama/state')
  assert.ok(write !== undefined && read !== undefined)

  const cases: Array<{ name: string; req: Record<string, unknown>; status: number }> = [
    { name: 'non-POST', req: { method: 'GET' }, status: 405 },
    {
      name: 'non-loopback Host',
      req: { headers: { host: '198.51.100.50:3080', origin: 'http://198.51.100.50:3080', 'content-type': 'text/plain' } },
      status: 403,
    },
    {
      name: 'cross-origin Origin',
      req: { headers: { host: '127.0.0.1:3080', origin: 'http://evil.example', 'content-type': 'text/plain' } },
      status: 403,
    },
    {
      name: 'non-loopback socket',
      req: {
        headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'text/plain' },
        socket: { remoteAddress: '198.51.100.50' },
      },
      status: 403,
    },
    {
      name: 'missing Origin and Referer',
      req: { headers: { host: '127.0.0.1:3080', 'content-type': 'application/json' } },
      status: 403,
    },
    {
      name: 'cross-origin Referer',
      req: { headers: { host: '127.0.0.1:3080', referer: 'http://evil.example/', 'content-type': 'text/plain' } },
      status: 403,
    },
    {
      name: 'same-origin Origin without auth cookie is rejected',
      req: { headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'text/plain' } },
      status: 403,
    },
    {
      name: 'same-origin Origin with auth cookie passes the guard',
      req: {
        headers: {
          host: '127.0.0.1:3080',
          origin: 'http://127.0.0.1:3080',
          cookie: 'dsh-auth-abc=v1.token',
          'content-type': 'text/plain',
        },
      },
      status: 415,
    },
    {
      name: 'Desktop shell cookie and UA pass the guard',
      req: {
        headers: {
          host: '127.0.0.1:3080',
          'user-agent': 'Mozilla/5.0 @deepseek-ai/dsh-desktop/0.2.1-rc.2 Electron/44.7.0',
          cookie: 'dsh-auth-abc=v1.token',
          'content-type': 'text/plain',
        },
      },
      status: 415,
    },
    {
      name: 'Desktop forged cookie is rejected',
      req: {
        headers: {
          host: '127.0.0.1:3080',
          'user-agent': 'Mozilla/5.0 @deepseek-ai/dsh-desktop/0.2.1-rc.2 Electron/44.7.0',
          cookie: 'dsh-auth-forged=v1.fake.fake',
          'content-type': 'text/plain',
        },
      },
      status: 403,
    },
    {
      name: 'Desktop UA without the auth cookie is rejected',
      req: {
        headers: {
          host: '127.0.0.1:3080',
          'user-agent': 'Mozilla/5.0 @deepseek-ai/dsh-desktop/0.2.1-rc.2 Electron/44.7.0',
          'content-type': 'text/plain',
        },
      },
      status: 403,
    },
    {
      name: 'Desktop cookie without the UA is rejected',
      req: {
        headers: {
          host: '127.0.0.1:3080',
          cookie: 'dsh-auth-abc=v1.token',
          'content-type': 'text/plain',
        },
      },
      status: 403,
    },
    {
      name: 'Desktop shell identity does not bypass a non-loopback socket',
      req: {
        headers: {
          host: '127.0.0.1:3080',
          'user-agent': 'Mozilla/5.0 @deepseek-ai/dsh-desktop/0.2.1-rc.2 Electron/44.7.0',
          cookie: 'dsh-auth-abc=v1.token',
          'content-type': 'text/plain',
        },
        socket: { remoteAddress: '198.51.100.50' },
      },
      status: 403,
    },
    {
      name: 'DSH Desktop 0.3 session cookie without UA passes without Origin/Referer',
      req: {
        headers: { host: '127.0.0.1:3080', cookie: 'dsh-desktop-session=valid-desktop', 'content-type': 'text/plain' },
      },
      status: 415,
    },
    {
      name: 'DSH Desktop 0.3 forged session cookie is rejected by verifyHost',
      req: {
        headers: { host: '127.0.0.1:3080', cookie: 'dsh-desktop-session=forged-desktop', 'content-type': 'text/plain' },
      },
      status: 403,
    },
    {
      name: 'DSH Desktop 0.3 empty session cookie does not bypass the origin check',
      req: {
        headers: { host: '127.0.0.1:3080', cookie: 'dsh-desktop-session=', 'content-type': 'text/plain' },
      },
      status: 403,
    },
    {
      name: 'DSH Desktop 0.3 session does not bypass a non-loopback socket',
      req: {
        headers: { host: '127.0.0.1:3080', cookie: 'dsh-desktop-session=valid-desktop', 'content-type': 'text/plain' },
        socket: { remoteAddress: '198.51.100.50' },
      },
      status: 403,
    },
    {
      name: 'same-origin Referer without auth cookie is rejected',
      req: { headers: { host: '127.0.0.1:3080', referer: 'http://127.0.0.1:3080/settings', 'content-type': 'text/plain' } },
      status: 403,
    },
    {
      name: 'same-origin Referer with auth cookie passes the guard',
      req: {
        headers: {
          host: '127.0.0.1:3080',
          referer: 'http://127.0.0.1:3080/settings',
          cookie: 'dsh-auth-abc=v1.token',
          'content-type': 'text/plain',
        },
      },
      status: 415,
    },
  ]

  for (const item of cases) {
    const res = fakeRes()
    await write({
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      ...item.req,
    }, res)
    assert.equal(res.statusCode, item.status, item.name)
  }

  const crossOriginRead = fakeRes()
  await read({ method: 'GET', headers: { host: '127.0.0.1:3080', origin: 'http://evil.example' } }, crossOriginRead)
  assert.equal(crossOriginRead.statusCode, 403)

  const badReadMethod = fakeRes()
  await read({ method: 'PUT', headers: { host: '127.0.0.1:3080' } }, badReadMethod)
  assert.equal(badReadMethod.statusCode, 405)
})

test('sensitive reads require an authenticated host session', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const ctx = {
    get: () => undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  const config = resolveConfig({ apiKey: 'k' })
  const adapter = {
    listModels: async () => [],
    accountHealth: () => undefined,
    routingTrace: () => [],
    stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } },
  }
  const pool = { resolveAll: async () => [], resolve: async () => { throw new Error('missing') } }
  const usage = { read: async () => undefined, usage: async () => undefined, clear: () => {} }
  applyRoutes(ctx, web, {
    config: () => config,
    adapter,
    pool,
    usage,
    verifyHost: async (req: { headers: { cookie?: string } }) => req.headers.cookie === 'dsh-auth-abc=valid',
  } as never)
  const state = routes.get('/dsh-ollama/state')
  const health = routes.get('/dsh-ollama/health')
  assert.ok(state !== undefined && health !== undefined)

  const anonymous = fakeRes()
  await state({ method: 'GET', headers: { host: '127.0.0.1:3080' } }, anonymous)
  assert.equal(anonymous.statusCode, 403)

  const forged = fakeRes()
  await state({ method: 'GET', headers: { host: '127.0.0.1:3080', cookie: 'dsh-auth-abc=fake' } }, forged)
  assert.equal(forged.statusCode, 403)

  const authenticated = fakeRes()
  await state({ method: 'GET', headers: { host: '127.0.0.1:3080', cookie: 'dsh-auth-abc=valid' } }, authenticated)
  assert.equal(authenticated.statusCode, 200)

  const publicHealth = fakeRes()
  await health({ method: 'GET', headers: { host: '127.0.0.1:3080' } }, publicHealth)
  assert.equal(publicHealth.statusCode, 200)

  const rebindingHealth = fakeRes()
  await health({ method: 'GET', headers: { host: 'evil.example:3080' } }, rebindingHealth)
  assert.equal(rebindingHealth.statusCode, 403)
  assert.match(rebindingHealth.body(), /non-local Host refused/)

  const crossOriginReferer = fakeRes()
  await health({ method: 'GET', headers: { host: '127.0.0.1:3080', referer: 'http://evil.example/page' } }, crossOriginReferer)
  assert.equal(crossOriginReferer.statusCode, 403)

  const sameOriginReferer = fakeRes()
  await health({ method: 'GET', headers: { host: '127.0.0.1:3080', referer: 'http://127.0.0.1:3080/settings' } }, sameOriginReferer)
  assert.equal(sameOriginReferer.statusCode, 200)
})

test('default Desktop verifier accepts only a host-verified cookie', async () => {
  const api = createServer((req, res) => {
    res.statusCode = req.headers.cookie?.includes('valid') === true ? 404 : 401
    res.end()
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const { port } = api.address() as AddressInfo
  try {
    const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
    const ctx = {
      get: () => undefined,
      effect: (fn: () => () => void) => { fn(); return () => {} },
    } as never
    const web = {
      register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
        routes.set(path, handler)
        return () => {}
      },
    } as never
    const config = resolveConfig({ apiKey: 'k' })
    const adapter = {
      listModels: async () => [],
      accountHealth: () => undefined,
      routingTrace: () => [],
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } },
    }
    const pool = {
      resolveAll: async () => [],
      resolve: async () => { throw new Error('missing') },
    }
    const usage = { read: async () => undefined, usage: async () => undefined, clear: () => {} }
    applyRoutes(ctx, web, { config: () => config, adapter, pool, usage } as never)
    const write = routes.get('/dsh-ollama/config')
    assert.ok(write !== undefined)

    const request = (cookie: string) => ({
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1', localPort: port },
      headers: {
        host: `127.0.0.1:${port}`,
        'user-agent': 'Mozilla/5.0 @deepseek-ai/dsh-desktop/0.2.1-rc.2 Electron/44.7.0',
        cookie,
        'content-type': 'text/plain',
      },
    })

    const valid = fakeRes()
    await write(request('dsh-auth-abc=valid'), valid)
    assert.equal(valid.statusCode, 415)

    const forged = fakeRes()
    await write(request('dsh-auth-forged=fake'), forged)
    assert.equal(forged.statusCode, 403)
  } finally {
    await new Promise<void>((resolve) => api.close(() => resolve()))
  }
})

test('cooldowns reset route invokes clearCooldowns and returns 200', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  let cleared = false
  const ctx = {
    get: () => undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  applyRoutes(ctx, web, {
    config: () => resolveConfig({}),
    adapter: {
      accountHealth: () => undefined,
      clearCooldowns: () => { cleared = true },
      routingTrace: () => [],
    } as never,
    pool: { resolveAll: async () => [] } as never,
    usage: { read: async () => null, usage: async () => null } as never,
    verifyDesktop: async () => true,
    verifyHost: async () => true,
  })

  const reset = routes.get('/dsh-ollama/cooldowns/reset')
  assert.ok(reset !== undefined)

  const res = fakeRes()
  await reset(postJson({}), res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body()), { ok: true })
  assert.equal(cleared, true)
})

test('health, status and state expose circuit and concurrency; reset clears the breaker (#201, #205)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const ctx = {
    get: () => undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ollama-routes-'))
  const config = resolveConfig({
    apiKey: 'k',
    apiBase: 'http://127.0.0.1:1',
    circuitBreakerFailureThreshold: 5,
  })
  const adapter = new OllamaCloudAdapter({
    config: () => config,
    resolveKey: async () => ({ key: 'ka', label: 'A', source: 'test' }),
    fetchImpl: (async () => new Response('{"error":"down"}', { status: 503 })) as typeof fetch,
    recordRequest: () => {},
    cooldownPath: join(dir, 'cooldowns.json'),
    stickyPath: join(dir, 'sticky.json'),
  })
  for (let index = 0; index < 5; index += 1) {
    await assert.rejects(async () => {
      for await (const _chunk of adapter.stream({
        provider: 'ollama-cloud',
        model: 'gpt-oss:120b',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
      })) {
        // exhaust the attempts
      }
    })
  }
  assert.equal(adapter.circuitState().state, 'open')

  applyRoutes(ctx, web, {
    config: () => config,
    adapter,
    pool: { resolveAll: async () => [{ key: 'ka', label: 'A', source: 'test' }] } as never,
    usage: { read: async () => null, usage: async () => null, clear: () => {} } as never,
    verifyHost: async () => true,
  } as never)

  const health = fakeRes()
  await routes.get('/dsh-ollama/health')!({ method: 'GET', headers: { host: '127.0.0.1:3080' } }, health)
  assert.equal(health.statusCode, 200)
  const healthBody = JSON.parse(health.body()) as { circuit?: { state?: string } }
  assert.equal(healthBody.circuit?.state, 'open')

  const status = fakeRes()
  await routes.get('/dsh-ollama/status')!({ method: 'GET', headers: { host: '127.0.0.1:3080' } }, status)
  assert.equal(status.statusCode, 200)
  const statusBody = JSON.parse(status.body()) as {
    circuit?: { state?: string }
    concurrency?: Array<{ label: string; inFlight: number; queued: number }>
  }
  assert.equal(statusBody.circuit?.state, 'open')
  assert.deepEqual(statusBody.concurrency, [{ label: 'A', inFlight: 0, queued: 0 }])

  const state = fakeRes()
  await routes.get('/dsh-ollama/state')!({ method: 'GET', headers: { host: '127.0.0.1:3080' } }, state)
  assert.equal(state.statusCode, 200)
  const stateBody = JSON.parse(state.body()) as {
    circuit?: { state?: string }
    accounts: Array<{ inFlight?: number; queued?: number }>
  }
  assert.equal(stateBody.circuit?.state, 'open')
  assert.equal(typeof stateBody.accounts[0]?.inFlight, 'number')
  assert.equal(typeof stateBody.accounts[0]?.queued, 'number')

  const reset = fakeRes()
  await routes.get('/dsh-ollama/cooldowns/reset')!(postJson({}), reset)
  assert.equal(reset.statusCode, 200)
  assert.equal(adapter.circuitState().state, 'closed')
})

test('config route normalizes routingStrategy and fallbackChains (#189, #190, #227)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const mutations: Array<Array<{ path: string[]; value?: unknown }>> = []
  const settings = {
    writable: true,
    describe: () => [],
    mutate: async (_ns: string, ops: Array<{ path: string[]; value?: unknown }>) => { mutations.push(ops) },
  }
  const ctx = {
    get: (name: string) => name === 'settings' ? settings : undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  applyRoutes(ctx, web, {
    config: () => resolveConfig({ apiKey: 'k' }),
    adapter: { accountHealth: () => undefined, routingTrace: () => [], listModels: async () => [] } as never,
    pool: { resolveAll: async () => [] } as never,
    usage: { read: async () => null, usage: async () => null, clear: () => {} } as never,
    verifyHost: async () => true,
  })
  const config = routes.get('/dsh-ollama/config')
  assert.ok(config !== undefined)
  const res = fakeRes()
  await config(postJson({
    routingStrategy: 'adaptive',
    fallbackChains: [
      { pattern: ' qwen* ', fallbacks: [' a ', 'a', '', 'b'], enabled: false },
      { pattern: '', fallbacks: ['x'] },
    ],
  }), res)
  assert.equal(res.statusCode, 200)
  const ops = mutations[0] ?? []
  assert.deepEqual(ops.find((op) => op.path[0] === 'routingStrategy'), {
    op: 'set',
    path: ['routingStrategy'],
    value: 'adaptive',
  })
  assert.deepEqual(ops.find((op) => op.path[0] === 'fallbackChains'), {
    op: 'set',
    path: ['fallbackChains'],
    value: [{ pattern: 'qwen*', fallbacks: ['a', 'b'], enabled: false }],
  })
})

test('config route rejects endpoint URLs that can leak the key (#136)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const mutations: unknown[] = []
  const settings = {
    writable: true,
    mutate: async (_ns: string, ops: unknown) => { mutations.push(ops) },
  }
  const ctx = {
    get: (name: string) => name === 'settings' ? settings : undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  applyRoutes(ctx, web, {
    config: () => resolveConfig({ apiKey: 'k' }),
    adapter: { accountHealth: () => undefined, routingTrace: () => [], listModels: async () => [] } as never,
    pool: { resolveAll: async () => [] } as never,
    usage: { read: async () => null, usage: async () => null, clear: () => {} } as never,
    verifyHost: async () => true,
  })

  const config = routes.get('/dsh-ollama/config')
  assert.ok(config !== undefined)

  for (const apiBase of [
    'file:///etc/passwd',
    'ftp://example.com',
    'https://user:pass@example.com',
    'https://example.com/#fragment',
    'http://169.254.169.254/latest/meta-data',
    'not a url',
  ]) {
    const rejected = fakeRes()
    await config(postJson({ apiBase }), rejected)
    assert.equal(rejected.statusCode, 400, `rejects ${apiBase}`)
    assert.match(rejected.body(), /apiBase/)
  }
  assert.equal(mutations.length, 0)

  const accepted = fakeRes()
  await config(postJson({ apiBase: 'https://proxy.example/v1' }), accepted)
  assert.equal(accepted.statusCode, 200)
  assert.equal(mutations.length, 1)
})

test('state reports a provider error instead of an empty catalog (#144)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const ctx = {
    get: () => undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  applyRoutes(ctx, web, {
    config: () => resolveConfig({ apiKey: 'k' }),
    adapter: {
      listModels: async () => { throw new Error('catalog down') },
      accountHealth: () => undefined,
      routingTrace: () => [],
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } },
    } as never,
    pool: { resolveAll: async () => [], resolve: async () => { throw new Error('missing') } } as never,
    usage: { read: async () => undefined, usage: async () => undefined, clear: () => {} } as never,
    verifyHost: async () => true,
  })

  const state = routes.get('/dsh-ollama/state')
  assert.ok(state !== undefined)
  const res = fakeRes()
  await state({
    method: 'GET',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
  }, res)
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body()) as { models: unknown[]; providerError?: string }
  assert.deepEqual(body.models, [])
  assert.equal(body.providerError, 'catalog down')
})

test('state exposes a read-only settings service (#140)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const ctx = {
    get: (name: string) => name === 'settings' ? { writable: false } : undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  applyRoutes(ctx, web, {
    config: () => resolveConfig({ apiKey: 'k' }),
    adapter: {
      listModels: async () => [],
      accountHealth: () => undefined,
      routingTrace: () => [],
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } },
    } as never,
    pool: { resolveAll: async () => [], resolve: async () => { throw new Error('missing') } } as never,
    usage: { read: async () => undefined, usage: async () => undefined, clear: () => {} } as never,
    verifyHost: async () => true,
  })

  const state = routes.get('/dsh-ollama/state')
  assert.ok(state !== undefined)
  const res = fakeRes()
  await state({
    method: 'GET',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
  }, res)
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body()) as { configWritable?: boolean }
  assert.equal(body.configWritable, false)
})

test('state redacts the credential source (#152)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const credentials = {
    describe: async () => ({ configured: true, writable: true, source: 'Bearer secret-token' }),
    set: async () => {},
    unset: async () => {},
  }
  const ctx = {
    get: (name: string) => name === 'credentials' ? credentials : undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  applyRoutes(ctx, web, {
    config: () => resolveConfig({ apiKey: 'k' }),
    adapter: {
      listModels: async () => [],
      accountHealth: () => undefined,
      routingTrace: () => [],
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } },
    } as never,
    pool: { resolveAll: async () => [], resolve: async () => { throw new Error('missing') } } as never,
    usage: { read: async () => undefined, usage: async () => undefined, clear: () => {} } as never,
    verifyHost: async () => true,
  })

  const state = routes.get('/dsh-ollama/state')
  assert.ok(state !== undefined)
  const res = fakeRes()
  await state({
    method: 'GET',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
  }, res)
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body()) as { key: { source?: string } }
  assert.equal(body.key.source, 'Bearer [redacted]')
})

test('probe route returns 3 account diagnostics without leaking keys (#191 AC-1)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const ctx = {
    get: () => undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  const keys = [
    { key: 'valid-secret-key', source: 'test', label: 'A' },
    { key: 'invalid-secret-key', source: 'test', label: 'B' },
    { key: 'timeout-secret-key', source: 'test', label: 'C' },
  ]
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization')
    if (auth === 'Bearer valid-secret-key') return new Response('{}', { status: 200 })
    if (auth === 'Bearer invalid-secret-key') return new Response('{"error":"unauthorized"}', { status: 401 })
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })
  }) as typeof fetch
  const config = resolveConfig({
    apiKey: 'valid-secret-key',
    usageUrl: 'https://probe.example/api/usage',
  })
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ollama-routes-probe-'))
  const adapter = new OllamaCloudAdapter({
    config: () => config,
    resolveKey: async () => keys[0]!,
    resolveKeys: async () => keys,
    fetchImpl,
    probeTimeoutMs: 30,
    now: () => 1000,
    cooldownPath: join(dir, 'cooldowns.json'),
    stickyPath: join(dir, 'sticky.json'),
  })
  applyRoutes(ctx, web, {
    config: () => config,
    adapter,
    pool: { resolveAll: async () => keys } as never,
    usage: { read: async () => null, usage: async () => null, clear: () => {} } as never,
    verifyHost: async () => true,
  } as never)

  const probe = routes.get('/dsh-ollama/accounts/probe')
  assert.ok(probe !== undefined)
  const res = fakeRes()
  await probe(postJson({}), res)
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body()) as {
    ok: boolean
    results: Array<{
      accountId: string
      ok: boolean
      httpStatus: number | null
      latencyMs: number
      cooldownUntil: number
      cooldownReason: string
      modelScopedCooldownsCount: number
      errorSummary: string
    }>
  }
  assert.equal(body.ok, true)
  assert.equal(body.results.length, 3)
  const byId = new Map(body.results.map((row) => [row.accountId, row]))
  assert.equal(byId.get('A')?.ok, true)
  assert.equal(byId.get('A')?.httpStatus, 200)
  assert.equal(byId.get('B')?.ok, false)
  assert.equal(byId.get('B')?.httpStatus, 401)
  assert.equal(byId.get('C')?.ok, false)
  assert.equal(byId.get('C')?.httpStatus, null)
  assert.match(byId.get('C')?.errorSummary ?? '', /timeout/)
  assert.equal(JSON.stringify(body).includes('valid-secret-key'), false)
  assert.equal(JSON.stringify(body).includes('invalid-secret-key'), false)
  assert.equal(JSON.stringify(body).includes('timeout-secret-key'), false)
})

test('probe route is single-flight, rate-limited and 404s an unknown account (#191 R-4)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const ctx = {
    get: () => undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  let probeCalls = 0
  let release: ((rows: unknown[]) => void) | undefined
  applyRoutes(ctx, web, {
    config: () => resolveConfig({ apiKey: 'k' }),
    adapter: {
      accountHealth: () => undefined,
      routingTrace: () => [],
      probeAccounts: async () => {
        probeCalls += 1
        return new Promise((resolve) => { release = resolve })
      },
    } as never,
    pool: {
      resolveAll: async () => [{ key: 'ka', source: 'test', label: 'A' }],
    } as never,
    usage: { read: async () => null, usage: async () => null, clear: () => {} } as never,
    verifyHost: async () => true,
  } as never)
  const probe = routes.get('/dsh-ollama/accounts/probe')
  assert.ok(probe !== undefined)

  const unknown = fakeRes()
  await probe(postJson({ accountId: 'ghost' }), unknown)
  assert.equal(unknown.statusCode, 404)
  assert.equal(probeCalls, 0)

  const first = fakeRes()
  const firstCall = probe(postJson({}), first)
  const startedAt = Date.now()
  while (release === undefined && Date.now() - startedAt < 2_000) {
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  assert.ok(release !== undefined, 'probe started before the deadline')
  const second = fakeRes()
  const secondCall = probe(postJson({}), second)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(probeCalls, 1)
  release?.([{
    accountId: 'A',
    label: 'A',
    ok: true,
    httpStatus: 200,
    latencyMs: 5,
    cooldownUntil: 0,
    cooldownReason: '',
    modelScopedCooldownsCount: 0,
    errorSummary: '',
  }])
  await Promise.all([firstCall, secondCall])
  assert.equal(first.statusCode, 200)
  assert.equal(second.statusCode, 200)
  assert.deepEqual(JSON.parse(first.body()), JSON.parse(second.body()))

  const limited = fakeRes()
  await probe(postJson({}), limited)
  assert.equal(limited.statusCode, 429)
})

test('targeted cooldown reset clears only the named account and rejects unknown ids (#191 AC-2, AC-4)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const ctx = {
    get: () => undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ollama-routes-reset-'))
  const keys = [
    { key: 'key-a', source: 'test', label: 'A' },
    { key: 'key-b', source: 'test', label: 'B' },
  ]
  const config = resolveConfig({ apiKey: 'key-a', circuitBreakerEnabled: false })
  const adapter = new OllamaCloudAdapter({
    config: () => config,
    resolveKey: async () => keys[0]!,
    resolveKeys: async () => keys,
    fetchImpl: (async () => new Response('{"error":"rate limited"}', { status: 429 })) as typeof fetch,
    recordRequest: () => {},
    cooldownPath: join(dir, 'cooldowns.json'),
    stickyPath: join(dir, 'sticky.json'),
  })
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream({
      provider: 'ollama-cloud',
      model: 'gpt-oss:120b',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
    })) {
      // cool both accounts
    }
  })
  assert.equal(adapter.accountHealth('key-a')?.reason, 'rate-limit')
  assert.equal(adapter.accountHealth('key-b')?.reason, 'rate-limit')

  applyRoutes(ctx, web, {
    config: () => config,
    adapter,
    pool: { resolveAll: async () => keys } as never,
    usage: { read: async () => null, usage: async () => null, clear: () => {} } as never,
    verifyHost: async () => true,
  } as never)
  const reset = routes.get('/dsh-ollama/cooldowns/reset')
  assert.ok(reset !== undefined)

  const onlyA = fakeRes()
  await reset(postJson({ accountId: 'A' }), onlyA)
  assert.equal(onlyA.statusCode, 200)
  assert.deepEqual(JSON.parse(onlyA.body()), { ok: true, accountId: 'A' })
  assert.equal(adapter.accountHealth('key-a'), undefined)
  assert.equal(adapter.accountHealth('key-b')?.reason, 'rate-limit')
  const persisted = JSON.parse(await readFile(join(dir, 'cooldowns.json'), 'utf8')) as {
    cooldowns: Record<string, unknown>
  }
  assert.equal(Object.keys(persisted.cooldowns).length, 1)

  const unknown = fakeRes()
  await reset(postJson({ accountId: 'ghost' }), unknown)
  assert.equal(unknown.statusCode, 404)
  assert.equal(adapter.accountHealth('key-b')?.reason, 'rate-limit')
})

test('status exposes adaptive health metrics per account (#190 R-5)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const ctx = {
    get: () => undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ollama-routes-health-'))
  const config = resolveConfig({ apiKey: 'ka', routingStrategy: 'adaptive' })
  const adapter = new OllamaCloudAdapter({
    config: () => config,
    resolveKey: async () => ({ key: 'ka', source: 'test', label: 'A' }),
    resolveKeys: async () => [{ key: 'ka', source: 'test', label: 'A' }],
    fetchImpl: (async () => new Response(
      '{"message":{"content":"ok"},"done":true,"done_reason":"stop"}',
      { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
    )) as typeof fetch,
    recordRequest: () => {},
    cooldownPath: join(dir, 'cooldowns.json'),
    stickyPath: join(dir, 'sticky.json'),
  })
  await collectAdapter(adapter, {
    provider: 'ollama-cloud',
    model: 'gpt-oss:120b',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
  })
  applyRoutes(ctx, web, {
    config: () => config,
    adapter,
    pool: { resolveAll: async () => [{ key: 'ka', source: 'test', label: 'A' }] } as never,
    usage: { read: async () => null, usage: async () => null, clear: () => {} } as never,
    verifyHost: async () => true,
  } as never)
  const status = routes.get('/dsh-ollama/status')
  assert.ok(status !== undefined)
  const res = fakeRes()
  await status({ method: 'GET', headers: { host: '127.0.0.1:3080' } }, res)
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body()) as {
    health?: Array<{ label: string; score: number; samples: number; errorRate: number; ttftMs: number | null }>
  }
  assert.equal(body.health?.length, 1)
  assert.equal(body.health?.[0]?.label, 'A')
  assert.equal(body.health?.[0]?.samples, 1)
  assert.equal(body.health?.[0]?.errorRate, 0)
  assert.equal(typeof body.health?.[0]?.score, 'number')
})

async function collectAdapter(
  adapter: OllamaCloudAdapter,
  options: GenerateOptions,
): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

function rawPostJson(text: string): unknown {
  const payload = Buffer.from(text)
  return {
    method: 'POST',
    headers: {
      host: '127.0.0.1:3080',
      origin: 'http://127.0.0.1:3080',
      'content-type': 'application/json',
    },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      yield payload
    },
  }
}

test('config export omits secrets and import supports dry-run, apply and rejects unsafe input (#202 AC-1..AC-4)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const mutations: Array<Array<{ op: string; path: string[]; value?: unknown }>> = []
  const settings = {
    writable: true,
    describe: () => [],
    mutate: async (_ns: string, ops: Array<{ op: string; path: string[]; value?: unknown }>) => { mutations.push(ops) },
  }
  const ctx = {
    get: (name: string) => name === 'settings' ? settings : undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  const config = resolveConfig({
    apiKey: 'sk-test-secret-123',
    accounts: [{ label: 'second', apiKey: 'sk-test-secret-123', apiKeyEnv: 'OLLAMA_API_KEY_2' }],
    modelOverrides: { 'model-1': { contextWindow: 32768 } },
    modelAccountRules: [{ pattern: 'model-*', account: 'second' }],
    fallbackChains: [{ pattern: 'model-1', fallbacks: ['model-2'] }],
    showSidebarQuota: false,
    transport: 'native',
  })
  const adapter = {
    listModels: async () => [],
    accountHealth: () => undefined,
    routingTrace: () => [],
    stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } },
  }
  applyRoutes(ctx, web, {
    config: () => config,
    adapter,
    pool: { resolveAll: async () => [], resolve: async () => { throw new Error('missing') } },
    usage: { read: async () => undefined, usage: async () => undefined, clear: () => {} },
    verifyHost: async () => true,
  } as never)

  const exportRoute = routes.get('/dsh-ollama/config/export')
  assert.ok(exportRoute !== undefined)
  const exported = fakeRes()
  await exportRoute({ method: 'GET', headers: { host: '127.0.0.1:3080' } }, exported)
  assert.equal(exported.statusCode, 200)
  const exportText = exported.body()
  assert.equal(exportText.includes('sk-test-secret-123'), false)
  assert.equal(exportText.includes('"apiKey"'), false)
  assert.match(exportText, /modelOverrides/)
  assert.match(exportText, /accountRules/)
  const document = JSON.parse(exportText) as Record<string, unknown>
  assert.equal(document.schemaVersion, 1)
  assert.deepEqual(document.accountLabels, ['default', 'second'])

  const importRoute = routes.get('/dsh-ollama/config/import')
  assert.ok(importRoute !== undefined)

  const dangerousUrl = fakeRes()
  await importRoute(postJson({
    dryRun: true,
    document: { schemaVersion: 1, apiBase: 'http://169.254.169.254' },
  }), dangerousUrl)
  assert.equal(dangerousUrl.statusCode, 400)

  const proto = fakeRes()
  await importRoute(rawPostJson('{"dryRun":true,"document":{"schemaVersion":1,"__proto__":{"polluted":true}}}'), proto)
  assert.equal(proto.statusCode, 400)
  assert.equal(({} as { polluted?: unknown }).polluted, undefined)

  const badExportedAt = fakeRes()
  await importRoute(postJson({
    dryRun: true,
    document: { schemaVersion: 1, exportedAt: 42 },
  }), badExportedAt)
  assert.equal(badExportedAt.statusCode, 400)

  const badPluginVersion = fakeRes()
  await importRoute(postJson({
    dryRun: true,
    document: { schemaVersion: 1, pluginVersion: '' },
  }), badPluginVersion)
  assert.equal(badPluginVersion.statusCode, 400)

  const apiBaseModel = fakeRes()
  await importRoute(postJson({
    dryRun: true,
    document: { schemaVersion: 1, modelOverrides: { apiBase: { contextWindow: 4096 } } },
  }), apiBaseModel)
  assert.equal(apiBaseModel.statusCode, 200)
  const apiBaseModelBody = JSON.parse(apiBaseModel.body()) as { changes: Array<{ field: string }> }
  assert.ok(apiBaseModelBody.changes.some((change) => change.field === 'modelOverrides'))

  const next = {
    ...document,
    showSidebarQuota: true,
    modelOverrides: { 'model-1': { contextWindow: 65536 } },
    accountRules: [
      { pattern: 'model-*', account: 'second' },
      { pattern: 'ghost-*', account: 'ghost' },
    ],
  }
  const dry = fakeRes()
  await importRoute(postJson({ dryRun: true, document: next }), dry)
  assert.equal(dry.statusCode, 200)
  const dryBody = JSON.parse(dry.body()) as {
    dryRun: boolean
    changes: Array<{ field: string }>
    warnings: string[]
  }
  assert.equal(dryBody.dryRun, true)
  assert.ok(dryBody.changes.some((change) => change.field === 'modelOverrides'))
  assert.ok(dryBody.changes.some((change) => change.field === 'showSidebarQuota'))
  assert.ok(dryBody.warnings.some((warning) => warning.includes('ghost')))
  assert.equal(mutations.length, 0)

  const apply = fakeRes()
  await importRoute(postJson({ dryRun: false, document: next }), apply)
  assert.equal(apply.statusCode, 200)
  const applyBody = JSON.parse(apply.body()) as { applied: boolean; warnings: string[] }
  assert.equal(applyBody.applied, true)
  assert.equal(mutations.length, 1)
  const ops = mutations[0] ?? []
  assert.ok(ops.some((entry) => entry.path[0] === 'showSidebarQuota' && entry.value === true))
  assert.ok(ops.some((entry) => entry.path[0] === 'modelOverrides'))
  assert.ok(ops.some((entry) => entry.path[0] === 'modelAccountRules'
    && Array.isArray(entry.value)
    && (entry.value as Array<{ account: string }>).every((rule) => rule.account === 'second')))
  assert.equal(ops.some((entry) => entry.path[0] === 'apiKey' || entry.path[0] === 'accounts'), false)
})

test('models ping route validates input, rate-limits per model and returns diagnostics (#208 AC-1..AC-3)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const ctx = {
    get: () => undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ollama-routes-ping-'))
  let mode: 'ok' | 'fail' = 'ok'
  const requests: Array<{ url: string; body: Record<string, unknown> }> = []
  const config = resolveConfig({ apiKey: 'k', circuitBreakerEnabled: false })
  const adapter = new OllamaCloudAdapter({
    config: () => config,
    resolveKey: async () => ({ key: 'k', source: 'test', label: 'acc1' }),
    resolveKeys: async () => [{ key: 'k', source: 'test', label: 'acc1' }],
    fetchImpl: (async (url: string, init?: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      if (mode === 'fail') return new Response('{"error":"upstream down"}', { status: 503 })
      return new Response(
        '{"message":{"role":"assistant","content":"OK"},"done":true,"done_reason":"stop"}',
        { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
      )
    }) as typeof fetch,
    recordRequest: () => {},
    cooldownPath: join(dir, 'cooldowns.json'),
    stickyPath: join(dir, 'sticky.json'),
  })
  applyRoutes(ctx, web, {
    config: () => config,
    adapter,
    pool: { resolveAll: async () => [{ key: 'k', source: 'test', label: 'acc1' }] } as never,
    usage: { read: async () => undefined, usage: async () => undefined, clear: () => {} },
    verifyHost: async () => true,
  } as never)
  const ping = routes.get('/dsh-ollama/models/ping')
  assert.ok(ping !== undefined)

  const ok = fakeRes()
  await ping(postJson({ modelId: 'deepseek-v3.2' }), ok)
  assert.equal(ok.statusCode, 200)
  const okBody = JSON.parse(ok.body()) as {
    ok: boolean
    modelId: string
    accountLabel: string
    transport: string
    ttftMs: number
    totalMs: number
    httpStatus: number
  }
  assert.equal(okBody.ok, true)
  assert.equal(okBody.modelId, 'deepseek-v3.2')
  assert.equal(okBody.accountLabel, 'acc1')
  assert.equal(okBody.transport, 'native')
  assert.equal(typeof okBody.ttftMs, 'number')
  assert.equal(typeof okBody.totalMs, 'number')
  assert.equal(okBody.httpStatus, 200)
  const nativeOptions = requests[0]?.body.options as { num_predict?: number } | undefined
  assert.equal(nativeOptions?.num_predict, 16)
  assert.equal(requests[0]?.body.think, false)

  const limited = fakeRes()
  await ping(postJson({ modelId: 'deepseek-v3.2' }), limited)
  assert.equal(limited.statusCode, 429)

  const empty = fakeRes()
  await ping(postJson({ modelId: '' }), empty)
  assert.equal(empty.statusCode, 400)

  const tooLong = fakeRes()
  await ping(postJson({ modelId: 'x'.repeat(201) }), tooLong)
  assert.equal(tooLong.statusCode, 400)

  mode = 'fail'
  const failed = fakeRes()
  await ping(postJson({ modelId: 'other-model' }), failed)
  assert.equal(failed.statusCode, 200)
  const failedBody = JSON.parse(failed.body()) as { ok: boolean; httpStatus: number; errorSummary?: string }
  assert.equal(failedBody.ok, false)
  assert.equal(failedBody.httpStatus, 503)
  assert.ok((failedBody.errorSummary ?? '').length > 0)
})

test('diagnostics route returns a sanitized report with the last 10 requests (#209 AC-1)', async () => {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const ctx = {
    get: () => undefined,
    effect: (fn: () => () => void) => { fn(); return () => {} },
  } as never
  const web = {
    register: ({ path, handler }: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(path, handler)
      return () => {}
    },
  } as never
  const tempHome = mkdtempSync(join(tmpdir(), 'dsh-ollama-diagnostics-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = tempHome
  try {
    for (let index = 0; index < 12; index += 1) {
      recordRequest('ollama-cloud', `model-${index}`, 1_000 + index, undefined, 'acc1', 'default', {
        ok: index % 2 === 0,
        latencyMs: 12,
        ...(index === 11
          ? { error: 'ollama_secret_999 /home/vadim/.dsh 192.168.1.111' }
          : {}),
      })
    }
    recordRequest('ollama-cloud', 'bad-time', 1e20, undefined, 'acc1', 'default', { ok: true, latencyMs: 1 })
    await flushRequestLog()
    const config = resolveConfig({
      apiKey: 'ollama_secret_999',
      accounts: [{ label: 'acc1', apiKey: 'ollama_secret_999' }],
      modelOverrides: { 'model-1': { contextWindow: 4096 } },
      modelAccountRules: [{ pattern: 'model-*', account: 'acc1' }],
    })
    applyRoutes(ctx, web, {
      config: () => config,
      adapter: {
        listModels: async () => [],
        accountHealth: () => undefined,
        routingTrace: () => [],
        stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } },
        circuitState: () => ({ state: 'closed', consecutiveFailures: 0, openUntil: null, retryAfterSec: 0 }),
        cooldownSummary: () => [{ reason: 'rate-limit', remainingMs: 60_000 }],
      } as never,
      pool: { resolveAll: async () => [], resolve: async () => { throw new Error('missing') } },
      usage: { read: async () => undefined, usage: async () => undefined, clear: () => {} },
      verifyHost: async () => true,
    } as never)
    const diagnostics = routes.get('/dsh-ollama/diagnostics')
    assert.ok(diagnostics !== undefined)
    const res = fakeRes()
    await diagnostics({ method: 'GET', headers: { host: '127.0.0.1:3080' } }, res)
    assert.equal(res.statusCode, 200)
    const text = res.body()
    assert.equal(text.includes('ollama_secret_999'), false)
    assert.equal(text.includes('/home/vadim'), false)
    assert.equal(text.includes('192.168.1.111'), false)
    const body = JSON.parse(text) as {
      pluginVersion: string
      nodeVersion: string
      platform: string
      accountRulesCount: number
      modelOverridesCount: number
      recentRequests: Array<{ model: string; error?: string }>
      markdown: string
    }
    assert.ok(body.pluginVersion !== '')
    assert.ok(body.nodeVersion !== '')
    assert.ok(body.platform !== '')
    assert.equal(body.accountRulesCount, 1)
    assert.equal(body.modelOverridesCount, 1)
    assert.equal(body.recentRequests.length, 10)
    assert.equal(body.recentRequests[0]?.model, 'model-2')
    assert.equal(body.recentRequests.at(-1)?.model, 'model-11')
    assert.equal(body.recentRequests.some((entry) => entry.model === 'bad-time'), false)
    assert.match(body.markdown, /## Ollama Cloud diagnostics/)
    assert.equal(Buffer.byteLength(body.markdown, 'utf8') <= 32 * 1024, true)

    for (let index = 0; index < 10; index += 1) {
      recordRequest('ollama-cloud', `big-${index}`, 2_000 + index, undefined, 'acc1', 'default', {
        ok: false,
        latencyMs: 12,
        error: `fail ${'x'.repeat(5_000)}`,
      })
    }
    await flushRequestLog()
    const capped = fakeRes()
    await diagnostics({ method: 'GET', headers: { host: '127.0.0.1:3080' } }, capped)
    assert.equal(capped.statusCode, 200)
    assert.equal(Buffer.byteLength(capped.body(), 'utf8') <= 32 * 1024, true)
    const cappedBody = JSON.parse(capped.body()) as { recentRequests: Array<{ model: string }> }
    assert.equal(cappedBody.recentRequests.at(-1)?.model, 'big-9')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})
