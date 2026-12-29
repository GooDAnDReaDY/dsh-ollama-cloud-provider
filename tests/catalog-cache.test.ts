import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { refreshCatalog } from '../src/catalog.ts'
import { catalogCachePath, clearCatalogSnapshot, loadCatalogSnapshot, saveCatalogSnapshot } from '../src/catalog-cache.ts'
import { resolveConfig } from '../src/config.ts'
import { GENERATED_MODELS } from '../src/models.generated.ts'

const base = 'https://catalog-cache.example'

test('persists a valid snapshot, rejects another endpoint and recovers from corruption', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ollama-cache-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const meta = GENERATED_MODELS['gpt-oss:120b']
    assert.ok(meta !== undefined)
    await saveCatalogSnapshot(base, ['gpt-oss:120b'], { 'gpt-oss:120b': meta })
    const snapshot = await loadCatalogSnapshot(base)
    assert.deepEqual(snapshot?.ids, ['gpt-oss:120b'])
    assert.equal(await loadCatalogSnapshot('https://other.example'), undefined)

    const path = catalogCachePath()
    assert.ok(path.startsWith(home))
    await writeFile(path, '{not json', 'utf8')
    assert.equal(await loadCatalogSnapshot(base), undefined)

    await saveCatalogSnapshot(base, ['gpt-oss:120b'], { 'gpt-oss:120b': meta })
    clearCatalogSnapshot()
    assert.equal(await loadCatalogSnapshot(base), undefined)
    assert.equal(await readFile(path, 'utf8').then(() => true).catch(() => false), false)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true }).catch((err: unknown) => { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err })
  }
})

test('serves an offline disk snapshot without a network call when autoRefresh is off', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ollama-cache-offline-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    await saveCatalogSnapshot(base, ['gpt-oss:120b'], {})
    let calls = 0
    const config = resolveConfig({ apiKey: 'k', apiBase: base, autoRefresh: false })
    const ids = await refreshCatalog(config, (async () => {
      calls += 1
      return new Response('{}', { status: 500 })
    }) as typeof fetch, false)
    assert.deepEqual(ids, ['gpt-oss:120b'])
    assert.equal(calls, 0)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true }).catch((err: unknown) => { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err })
  }
})

test('writes the snapshot with restrictive permissions (#152)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ollama-cache-mode-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    await saveCatalogSnapshot(base, ['gpt-oss:120b'], {})
    const info = await stat(catalogCachePath())
    assert.equal(info.mode & 0o777, 0o600)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true }).catch((err: unknown) => { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err })
  }
})

test('rejects prototype keys in cached meta and calibrations (#226)', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ollama-cache-proto-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const protoBase = 'https://proto-cache.example'
    const now = Date.now()
    const path = catalogCachePath()
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify({
      version: 1,
      baseURL: protoBase,
      at: now,
      ids: ['m1', '__proto__'],
      meta: JSON.parse('{"__proto__":{"id":"__proto__","contextWindow":1024,"input":["text"],"reasoning":[]},"m1":{"id":"m1","contextWindow":2048,"input":["text"],"reasoning":[]}}'),
      calibrated: JSON.parse(`{"__proto__":{"calibratedContextWindow":4096,"at":${now}},"m1":{"calibratedContextWindow":1024,"at":${now}}}`),
    }), 'utf8')
    const snapshot = await loadCatalogSnapshot(protoBase)
    assert.ok(snapshot !== undefined)
    assert.equal(Object.getPrototypeOf(snapshot.meta), Object.prototype)
    assert.deepEqual(Object.keys(snapshot.meta), ['m1'])
    assert.equal(Object.getPrototypeOf(snapshot.calibrated), Object.prototype)
    assert.deepEqual(snapshot.calibrated, { m1: 1024 })
    clearCatalogSnapshot()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true }).catch((err: unknown) => { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err })
  }
})
