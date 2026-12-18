import assert from 'node:assert/strict'
import test from 'node:test'

import { isNewerVersion, isTrustedReadRequest, isTrustedReadRequestVerified, isTrustedUpdateRequest, isTrustedUpdateRequestVerified } from '../src/plugin-updater.ts'

test('compares release and prerelease versions', () => {
  assert.equal(isNewerVersion('0.5.0', '0.5.1'), true)
  assert.equal(isNewerVersion('0.5.0', '0.5.0'), false)
  assert.equal(isNewerVersion('0.5.1', '0.5.0'), false)
  assert.equal(isNewerVersion('0.5.0-rc.1', '0.5.0'), true)
  assert.equal(isNewerVersion('0.5.0', '0.5.0-rc.1'), false)
})

test('accepts only a loopback same-origin update request', () => {
  const headers = {
    'x-dsh-plugin-update': '1',
    'sec-fetch-site': 'same-origin',
    origin: 'http://127.0.0.1:3080',
    host: '127.0.0.1:3080',
  }
  assert.equal(isTrustedUpdateRequest({ headers, socket: { remoteAddress: '127.0.0.1' } }), true)
  assert.equal(isTrustedUpdateRequest({ headers, socket: { remoteAddress: '10.0.0.5' } }), false)
  assert.equal(isTrustedUpdateRequest({
    headers: { ...headers, origin: 'http://evil.example:3080' },
    socket: { remoteAddress: '127.0.0.1' },
  }), false)
  assert.equal(isTrustedUpdateRequest({
    headers: { ...headers, 'x-dsh-plugin-update': '0' },
    socket: { remoteAddress: '127.0.0.1' },
  }), false)
})

test('refuses a rebinding origin whose host only starts with 127 (#135)', () => {
  const rebinding = {
    'x-dsh-plugin-update': '1',
    'sec-fetch-site': 'same-origin',
    origin: 'http://127.0.0.1.attacker.example:3080',
    host: '127.0.0.1.attacker.example:3080',
  }
  assert.equal(isTrustedUpdateRequest({ headers: rebinding, socket: { remoteAddress: '127.0.0.1' } }), false)
  assert.equal(isTrustedUpdateRequest({
    headers: { ...rebinding, host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
  }), false)
  assert.equal(isTrustedUpdateRequest({
    headers: rebinding,
    socket: { remoteAddress: '127.0.0.1.attacker.example' },
  }), false)
})

test('update status accepts only a local host and rejects rebinding (#137)', () => {
  assert.equal(isTrustedReadRequest({ headers: { host: '127.0.0.1:3080' } }), true)
  assert.equal(isTrustedReadRequest({ headers: { host: 'localhost:3080' } }), true)
  assert.equal(isTrustedReadRequest({ headers: { host: 'evil.example:3080' } }), false)
  assert.equal(isTrustedReadRequest({ headers: { host: '127.0.0.1.attacker.example:3080' } }), false)
  assert.equal(isTrustedReadRequest({ headers: {} }), false)
  assert.equal(isTrustedReadRequest({
    headers: { host: '127.0.0.1:3080', origin: 'http://evil.example:3080' },
  }), false)
  assert.equal(isTrustedReadRequest({
    headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
  }), true)
})

test('desktop shell requests require host verification', async () => {
  const desktop = {
    method: 'POST',
    headers: {
      'x-dsh-plugin-update': '1',
      'user-agent': 'Mozilla/5.0 @deepseek-ai/dsh-desktop/0.2.3 Electron/1.0',
      cookie: 'dsh-auth-abc=1',
    },
    socket: { remoteAddress: '127.0.0.1', localPort: 3080 },
  }
  let calls = 0
  assert.equal(await isTrustedUpdateRequestVerified(desktop, async () => { calls += 1; return true }), true)
  assert.equal(calls, 1)
  assert.equal(await isTrustedUpdateRequestVerified(desktop, async () => false), false)
  assert.equal(await isTrustedUpdateRequestVerified(desktop, undefined), false)
  assert.equal(await isTrustedUpdateRequestVerified({
    headers: { ...desktop.headers, 'x-dsh-plugin-update': '0' },
    socket: desktop.socket,
  }, async () => true), false)
  const read = {
    headers: { 'user-agent': desktop.headers['user-agent'], cookie: desktop.headers.cookie },
    socket: desktop.socket,
  }
  assert.equal(await isTrustedReadRequestVerified(read, async () => true), true)
  assert.equal(await isTrustedReadRequestVerified(read, async () => false), false)

  const desktop03 = {
    method: 'POST',
    headers: { 'x-dsh-plugin-update': '1', cookie: 'dsh-desktop-session=secret' },
    socket: desktop.socket,
  }
  assert.equal(await isTrustedUpdateRequestVerified(desktop03, async () => true), true)
  assert.equal(await isTrustedUpdateRequestVerified(desktop03, async () => false), false)
  const read03 = { headers: { cookie: 'dsh-desktop-session=secret' }, socket: desktop.socket }
  assert.equal(await isTrustedReadRequestVerified(read03, async () => true), true)
  assert.equal(await isTrustedUpdateRequestVerified({
    headers: { ...desktop03.headers, cookie: 'dsh-desktop-session=' },
    socket: desktop.socket,
  }, async () => true), false)
})
