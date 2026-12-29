import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  name: string
  version: string
}

function hasBash(): boolean {
  return spawnSync('bash', ['-c', 'true']).status === 0
}

function hasDeploy(): boolean {
  return existsSync(join(root, 'deploy.sh'))
}

type CurlMode = 'always_200' | 'always_500' | 'host_auth_401' | 'auth_required'

function stubs(mode: CurlMode): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ollama-deploy-'))
  const dsh = join(directory, 'dsh')
  writeFileSync(dsh, [
    '#!/usr/bin/env bash',
    `if [ "$1" = "plugin" ] && [ "$4" = "list" ]; then echo "${manifest.name}@${manifest.version}"; fi`,
    'exit 0',
    '',
  ].join('\n'))
  chmodSync(dsh, 0o755)
  const journalctl = join(directory, 'journalctl')
  writeFileSync(journalctl, ['#!/usr/bin/env bash', 'exit 0', ''].join('\n'))
  chmodSync(journalctl, 0o755)
  const curl = join(directory, 'curl')
  writeFileSync(curl, `#!/usr/bin/env bash
set -euo pipefail
mode="${mode}"
jar_write=""
jar_read=""
config_file=""
config_stdin=""
args=("$@")
for ((i=0; i<\${#args[@]}; i++)); do
  case "\${args[i]}" in
    -c) jar_write="\${args[i+1]:-}" ;;
    -b) jar_read="\${args[i+1]:-}" ;;
    -K)
      if [ "\${args[i+1]:-}" = "-" ]; then config_stdin=1; else config_file="\${args[i+1]:-}"; fi
      ;;
  esac
done
if [ -n "$config_stdin" ]; then
  body="$(cat)"
  if printf '%s' "$body" | grep -q 'token=' && [ -n "$jar_write" ]; then
    printf '# Netscape HTTP Cookie File\\n127.0.0.1\\tFALSE\\t/\\tFALSE\\t0\\tdsh-session\\tabc\\n' > "$jar_write"
  fi
  exit 0
fi
case "$mode" in
  always_200) printf '%s' "200" ;;
  always_500) printf '%s' "500" ;;
  host_auth_401) printf '%s' "401" ;;
  auth_required)
    if [ -n "$config_file" ] || [ -n "$jar_read" ]; then printf '%s' "200"; else printf '%s' "401"; fi
    ;;
esac
`,
  )
  chmodSync(curl, 0o755)
  return directory
}

function deploy(
  mode: string,
  version: string | undefined,
  curlMode: CurlMode,
  approved: boolean,
  extraEnv: Record<string, string> = {},
): {
  status: number | null
  stdout: string
  stderr: string
} {
  const directory = stubs(curlMode)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${directory}:${process.env.PATH ?? ''}`,
    DSH_WEB_BASE: 'http://127.0.0.1:3080',
    DSH_WEB_UNIT: 'dsh-ollama-deploy-test.service',
    ...extraEnv,
  }
  delete env.DSH_WEB_TOKEN
  delete env.DSH_WEB_COOKIE
  Object.assign(env, extraEnv)
  if (approved) env.DSH_OLLAMA_APPROVED = 'yes'
  else delete env.DSH_OLLAMA_APPROVED
  const args = [join(root, 'deploy.sh'), mode]
  if (version !== undefined) args.push(version)
  const result = spawnSync('bash', args, { cwd: root, env, encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

test('deploy.sh install requires explicit approval (#143)', (t) => {
  if (!hasBash() || !hasDeploy()) return t.skip('bash or deploy.sh is unavailable')
  const result = deploy('install', manifest.version, 'always_200', false)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /explicit approval/)
})

test('deploy.sh install installs the exact version and runs post-install checks (#143)', (t) => {
  if (!hasBash() || !hasDeploy()) return t.skip('bash or deploy.sh is unavailable')
  const result = deploy('install', manifest.version, 'always_200', true)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, new RegExp(`installing ${manifest.name}@${manifest.version.replaceAll('.', '\\.')}`))
  assert.match(result.stdout, /post-install checks passed/)
})

test('deploy.sh install refuses a version that differs from package.json (#143)', (t) => {
  if (!hasBash() || !hasDeploy()) return t.skip('bash or deploy.sh is unavailable')
  const result = deploy('install', '0.0.0', 'always_200', true)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /does not match package\.json/)
})

test('deploy.sh verify fails when health is not 200 (#143)', (t) => {
  if (!hasBash() || !hasDeploy()) return t.skip('bash or deploy.sh is unavailable')
  const result = deploy('verify', manifest.version, 'always_500', false)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /health check returned HTTP 500/)
})

test('deploy.sh verify passes when the installed version is healthy (#143)', (t) => {
  if (!hasBash() || !hasDeploy()) return t.skip('bash or deploy.sh is unavailable')
  const result = deploy('verify', undefined, 'always_200', false)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /post-install checks passed/)
})

test('deploy.sh verify reports host authentication on anonymous 401 (#183)', (t) => {
  if (!hasBash() || !hasDeploy()) return t.skip('bash or deploy.sh is unavailable')
  const result = deploy('verify', manifest.version, 'host_auth_401', false)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /host authentication is enabled/)
  assert.match(result.stderr, /DSH_WEB_TOKEN or DSH_WEB_COOKIE/)
})

test('deploy.sh verify accepts DSH_WEB_COOKIE for authenticated health checks (#183)', (t) => {
  if (!hasBash() || !hasDeploy()) return t.skip('bash or deploy.sh is unavailable')
  const result = deploy('verify', manifest.version, 'auth_required', false, {
    DSH_WEB_COOKIE: 'dsh-session=secret',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /post-install checks passed/)
})

test('deploy.sh verify exchanges DSH_WEB_TOKEN for a session cookie (#183)', (t) => {
  if (!hasBash() || !hasDeploy()) return t.skip('bash or deploy.sh is unavailable')
  const result = deploy('verify', manifest.version, 'auth_required', false, {
    DSH_WEB_TOKEN: 'one_time_token_123',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /web UI: authenticated/)
  assert.match(result.stdout, /post-install checks passed/)
})

test('deploy.sh verify rejects unsupported characters in DSH_WEB_COOKIE (#183)', (t) => {
  if (!hasBash() || !hasDeploy()) return t.skip('bash or deploy.sh is unavailable')
  const quoting = deploy('verify', manifest.version, 'auth_required', false, {
    DSH_WEB_COOKIE: 'bad"cookie',
  })
  assert.notEqual(quoting.status, 0)
  assert.match(quoting.stderr, /DSH_WEB_COOKIE contains unsupported characters/)
  const escaping = deploy('verify', manifest.version, 'auth_required', false, {
    DSH_WEB_COOKIE: 'bad\\cookie',
  })
  assert.notEqual(escaping.status, 0)
  assert.match(escaping.stderr, /DSH_WEB_COOKIE contains unsupported characters/)
})
