import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

// Default mode is `prepublishOnly`: refuse a dirty tree so an artifact can never
// be built from uncommitted state. `--verify-release` additionally proves the
// published artifact is reproducible: `v<version>` at HEAD and npm `gitHead`
// equal to HEAD. Legacy 0.1.43 has no gitHead and fails by design.
const verifyRelease = process.argv.includes('--verify-release')
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const failures = []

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

if (verifyRelease) {
  const tag = 'v' + pkg.version
  const head = run('git', ['rev-parse', 'HEAD'])
  const tagged = run('git', ['rev-parse', '--verify', '--quiet', 'refs/tags/' + tag + '^{commit}'], true)
  if (!tagged) failures.push('missing release tag ' + tag)
  else if (run('git', ['merge-base', '--is-ancestor', tagged, head], true) === null) {
    failures.push(tag + ' at ' + tagged + ' is not an ancestor of HEAD ' + head)
  }
  const gitHead = run('npm', ['view', pkg.name + '@' + pkg.version, 'gitHead'], true)
  if (!gitHead || gitHead === 'undefined' || gitHead === 'null') {
    failures.push('published ' + pkg.version + ' has no gitHead; it cannot be reproduced from git')
  } else if (gitHead !== tagged) {
    failures.push('npm gitHead ' + gitHead + ' does not match tagged commit ' + tagged)
  }
}

if (failures.length) {
  for (const failure of failures) console.error('release-gate: ' + failure)
  process.exit(1)
}
console.log(verifyRelease
  ? 'release-gate: ' + pkg.name + '@' + pkg.version + ' is tagged at HEAD and reproducible'
  : 'release-gate: working tree is clean')
