import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const script = join(root, 'scripts', 'pack-check.mjs')
const required = [
  'package.json', 'LICENSE', 'NOTICE', 'README.md', 'README.zh.md', 'README.ru.md',
  'CHANGELOG.md', 'cordis.patch.yml', 'lib/index.js', 'lib/index.d.ts', 'lib/client.js',
  'media/visual-verification.png',
]

function tempPackage(extra: string[] = [], remove?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ollama-pack-'))
  const files = [...required, ...extra]
  for (const rel of files) {
    if (rel === 'package.json') continue
    const target = join(dir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, rel.endsWith('.png') ? Buffer.from([1]) : 'x')
  }
  if (remove !== undefined) rmSync(join(dir, remove))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pack-test', version: '1.0.0', files }))
  return dir
}

async function run(dir: string) {
  const result = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' })
  await rm(dir, { recursive: true }).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  })
  return result
}

test('pack-check rejects missing required, forbidden and oversized files', async (t) => {
  if (!existsSync(script)) return t.skip('internal scripts are not published')
  const ok = await run(tempPackage())
  assert.equal(ok.status, 0, ok.stderr)
  const missing = await run(tempPackage([], 'lib/client.js'))
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /missing required file: lib\/client\.js/)
  const forbidden = await run(tempPackage(['docs/leak.md']))
  assert.notEqual(forbidden.status, 0)
  assert.match(forbidden.stderr, /forbidden package path: docs\/leak\.md/)
  const bigDir = tempPackage(['big.bin'])
  writeFileSync(join(bigDir, 'big.bin'), Buffer.alloc(270000, 1))
  const big = await run(bigDir)
  assert.notEqual(big.status, 0)
  assert.match(big.stderr, /file exceeds 262144 bytes: big\.bin/)
})
