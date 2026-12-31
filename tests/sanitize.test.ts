import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveConfig } from '../src/config.ts'
import { exportPortableConfig } from '../src/config-portability.ts'
import {
  redactText,
  safeErrorMessage,
  sanitizeDiagnosticValue,
  sanitizeDiagnosticsText,
  sanitizeUrl,
} from '../src/sanitize.ts'

test('sanitizes endpoint userinfo and secret query params', () => {
  const url = sanitizeUrl('https://user:pass@example.com/v1?api_key=secret&x=1&token=abc#frag')
  assert.equal(url.includes('user'), false)
  assert.equal(url.includes('pass'), false)
  assert.equal(url.includes('secret'), false)
  assert.equal(url.includes('token'), false)
  assert.match(url, /x=1/)
  assert.equal(sanitizeUrl('not a url'), 'not a url')
})

test('redacts credentials, control characters and long text', () => {
  const text = redactText('Bearer abc.def \u0001 api_key=secret sk-1234567890 ' + 'x'.repeat(400))
  assert.equal(text.includes('abc.def'), false)
  assert.equal(text.includes('secret'), false)
  assert.equal(text.includes('1234567890'), false)
  assert.equal(text.includes('\u0001'), false)
  assert.ok(text.length <= 300)
  assert.equal(safeErrorMessage(new Error('password=hunter2')), 'password=[redacted]')
})

test('diagnostic sanitizer masks keys, headers, paths and private IPs (#209 AC-1)', () => {
  const raw = [
    'Authorization: Bearer abc.def',
    'Cookie: session=topsecret',
    'key ollama_secret_999 and sk-test-secret-123',
    'path /home/vadim/.dsh and C:\\Users\\vadim\\AppData',
    'ip 192.168.1.111 and 10.0.0.5 and 172.16.4.2',
    'ipv6 ::1 and fc00::1 and fe80::1 and fd12:3456::7 and 2606:4700::1111',
  ].join('\n')
  const clean = sanitizeDiagnosticsText(raw)
  assert.equal(clean.includes('ollama_secret_999'), false)
  assert.equal(clean.includes('sk-test-secret-123'), false)
  assert.equal(clean.includes('abc.def'), false)
  assert.equal(clean.includes('topsecret'), false)
  assert.equal(clean.includes('/home/vadim'), false)
  assert.equal(clean.includes('C:\\Users\\vadim'), false)
  assert.equal(clean.includes('192.168.1.111'), false)
  assert.equal(clean.includes('10.0.0.5'), false)
  assert.equal(clean.includes('172.16.4.2'), false)
  assert.equal(clean.includes('::1 and'), false)
  assert.equal(clean.includes('fc00::1'), false)
  assert.equal(clean.includes('fe80::1'), false)
  assert.equal(clean.includes('fd12:3456::7'), false)
  assert.equal(clean.includes('2606:4700::1111'), true)
  assert.match(clean, /\n/)
  assert.equal(clean.includes('Authorization: [redacted]'), true)

  const input = JSON.parse('{"__proto__":{"polluted":true},"nested":{"path":"/home/vadim/.dsh"}}') as unknown
  const value = sanitizeDiagnosticValue(input) as Record<string, unknown>
  const text = JSON.stringify(value)
  assert.equal(text.includes('/home/vadim'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(value, '__proto__'), false)
})

test('portable config export uses the allowlist with no secret material (#202 AC-1)', () => {
  const config = resolveConfig({
    apiKey: 'sk-test-secret-123',
    accounts: [{ label: 'second', apiKey: 'sk-test-secret-123' }],
    modelOverrides: { 'model-1': { contextWindow: 4096 } },
    modelAccountRules: [{ pattern: 'model-*', account: 'second' }],
  })
  const document = exportPortableConfig(config, new Date('2026-01-01T00:00:00.000Z'))
  const text = JSON.stringify(document)
  assert.equal(text.includes('sk-test-secret-123'), false)
  assert.equal(text.includes('"apiKey"'), false)
  assert.equal(document.schemaVersion, 1)
  assert.deepEqual(document.modelOverrides, { 'model-1': { contextWindow: 4096 } })
  assert.deepEqual(document.accountRules, [{ pattern: 'model-*', account: 'second' }])
  assert.deepEqual(document.accountLabels, ['default', 'second'])
})
