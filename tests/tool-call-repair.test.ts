import assert from 'node:assert/strict'
import test from 'node:test'

import { repairToolCallArguments } from '../src/transports/tool-call-repair.ts'

test('repairs markdown fence and trailing comma (AC-1)', () => {
  const result = repairToolCallArguments('```json\n{"path": "a.ts",}\n```')
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.value, { path: 'a.ts' })
  assert.equal(result.argumentsText, '{"path":"a.ts"}')
  assert.equal(result.repair, 'markdown-fence')
})

test('unwraps double-serialized JSON string (AC-2)', () => {
  const raw = JSON.stringify(JSON.stringify({ cmd: 'ls' }))
  const result = repairToolCallArguments(raw)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.value, { cmd: 'ls' })
  assert.equal(result.repair, 'double-serialized')
})

test('escapes raw newlines inside string literals', () => {
  const result = repairToolCallArguments('{"text":"line1\nline2"}')
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.value, { text: 'line1\nline2' })
})

test('keeps valid JSON on the fast path without repair metadata', () => {
  const object = { path: 'a.ts' }
  const fromObject = repairToolCallArguments(object)
  assert.equal(fromObject.ok, true)
  assert.equal(fromObject.ok ? fromObject.repair : 'x', undefined)
  assert.deepEqual(fromObject.ok ? fromObject.value : undefined, object)

  const fromString = repairToolCallArguments('{"path":"a.ts"}')
  assert.equal(fromString.ok, true)
  assert.equal(fromString.ok ? fromString.repair : 'x', undefined)
})

test('leaves garbage and truncated payloads untouched (AC-3, AC-4)', () => {
  assert.deepEqual(repairToolCallArguments('not json at all'), { ok: false })
  assert.deepEqual(repairToolCallArguments('{"content": "abc', { truncated: true }), { ok: false })
  assert.deepEqual(repairToolCallArguments('{"content": "abc'), { ok: false })
  assert.deepEqual(repairToolCallArguments(''), { ok: false })
})

test('does not complete an object missing closing fields', () => {
  assert.deepEqual(repairToolCallArguments('{"path":'), { ok: false })
  assert.deepEqual(repairToolCallArguments('{"path": "a.ts"'), { ok: false })
})
