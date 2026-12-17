#!/usr/bin/env node
import { execSync } from 'node:child_process'
import fs from 'node:fs'

const WARN_LIMIT = 250 * 1024
const BLOCK_LIMIT = 262144
const REQUIRED_FILES = [
  'package.json', 'LICENSE', 'NOTICE', 'README.md', 'README.zh.md', 'README.ru.md', 'CHANGELOG.md',
  'cordis.patch.yml', 'lib/index.js', 'lib/index.d.ts', 'lib/client.js', 'media/visual-verification.png',
]
const FORBIDDEN_FILES = [
  /^AGENTS\.md$/, /^index\.md$/, /^docs\//, /^scripts\//, /^tests?\//, /^\.github\//, /^\.gitea\//,
  /^\.worktrees\//, /^\.planning\//, /^openwiki\//, /^src\//, /\.map$/, /\.tgz$/,
]

// Ensure release tarballs are not left in source root (#128)
const rootFiles = fs.readdirSync(process.cwd())
const strayTarballs = rootFiles.filter((f) => f.endsWith('.tgz'))
if (strayTarballs.length > 0) {
  console.error(`[pack:check] ERROR: Untracked release tarballs found in source root: ${strayTarballs.join(', ')}. Artifacts must be created outside checkout.`)
  process.exit(1)
}

try {
  const jsonStr = execSync('npm pack --dry-run --json', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const parsed = JSON.parse(jsonStr)
  let pkg = parsed
  if (Array.isArray(parsed)) {
    pkg = parsed[0]
  } else if (parsed && typeof parsed === 'object') {
    const values = Object.values(parsed)
    if (values.length > 0 && values[0]?.files) {
      pkg = values[0]
    }
  }
  const files = pkg.files || []
  const errors = []
  const warnings = []
  const paths = new Set(files.map((f) => f.path))
  for (const required of REQUIRED_FILES) {
    if (!paths.has(required)) errors.push(`missing required file: ${required}`)
  }
  for (const f of files) {
    if (f.size > BLOCK_LIMIT) errors.push(`file exceeds ${BLOCK_LIMIT} bytes: ${f.path} (${f.size})`)
    else if (f.size > WARN_LIMIT) warnings.push(`file exceeds warn limit ${WARN_LIMIT} bytes: ${f.path} (${f.size})`)
    if (FORBIDDEN_FILES.some((pattern) => pattern.test(f.path))) errors.push(`forbidden package path: ${f.path}`)
  }
  for (const warning of warnings) console.warn(`[pack:check] WARN: ${warning}`)
  for (const error of errors) console.error(`[pack:check] ERROR: ${error}`)

  if (errors.length > 0) {
    process.exit(1)
  }

  console.log(`[pack:check] OK: ${files.length} files packed (${pkg.size} bytes uncompressed / ${pkg.unpackedSize} bytes unpacked). Required/forbidden files and ${BLOCK_LIMIT}-byte limit verified.`)
} catch (err) {
  console.error('[pack:check] Failed to check pack size:', err.message || err)
  process.exit(1)
}
