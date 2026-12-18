import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Default mode is `prepublishOnly`: refuse a dirty tree so an artifact can never
// be built from uncommitted state. `--verify-release` additionally proves the
// published artifact is reproducible: `v<version>` at HEAD and npm `gitHead`
// equal to HEAD. Legacy 0.1.43 has no gitHead and fails by design.
const verifyRelease = process.argv.includes('--verify-release')
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const failures = []

function localPackShasum() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-release-gate-'))
  try {
    run('npm', ['pack', '--pack-destination', dir, '--silent'])
    const file = readdirSync(dir).find((name) => name.endsWith('.tgz'))
    if (file === undefined) return null
    return createHash('sha1').update(readFileSync(join(dir, file))).digest('hex')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function run(command, args, allowFailure = false) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (error) {
    if (allowFailure) return null
    throw error
  }
}

const status = run('git', ['status', '--porcelain'])
if (status) failures.push('working tree is not clean:\n' + status)

let verifiedByDigest = false
if (verifyRelease) {
  const tag = 'v' + pkg.version
  const head = run('git', ['rev-parse', 'HEAD'])
  const tagged = run('git', ['rev-parse', '--verify', '--quiet', 'refs/tags/' + tag + '^{commit}'], true)
  if (!tagged) failures.push('missing release tag ' + tag)
  else if (run('git', ['merge-base', '--is-ancestor', tagged, head], true) === null) {
    failures.push(tag + ' at ' + tagged + ' is not an ancestor of HEAD ' + head)
  }
  const gitHead = run('npm', ['view', pkg.name + '@' + pkg.version, 'gitHead'], true)
  if (gitHead && gitHead !== 'undefined' && gitHead !== 'null') {
    if (gitHead !== tagged) failures.push('npm gitHead ' + gitHead + ' does not match tagged commit ' + tagged)
  } else {
    const publishedShasum = run('npm', ['view', pkg.name + '@' + pkg.version, 'dist.shasum'], true)
    if (!publishedShasum || publishedShasum === 'undefined' || publishedShasum === 'null') {
      failures.push('published ' + pkg.version + ' has no gitHead or dist.shasum')
    } else if (localPackShasum() !== publishedShasum) {
      failures.push('published tarball shasum ' + publishedShasum + ' does not match local pack')
    } else {
      verifiedByDigest = true
    }
  }
}

if (failures.length) {
  for (const failure of failures) console.error('release-gate: ' + failure)
  process.exit(1)
}
console.log(verifyRelease
  ? 'release-gate: ' + pkg.name + '@' + pkg.version + (verifiedByDigest ? ' matches published tarball digest' : ' is tagged at HEAD and reproducible')
  : 'release-gate: working tree is clean')
