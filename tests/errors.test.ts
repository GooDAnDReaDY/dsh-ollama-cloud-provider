import assert from 'node:assert/strict'
import test from 'node:test'

import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'

import { classifyResponseError, isContextLengthText, parseContextLimit } from '../src/errors.ts'

test('classifies context length exceeded and extracts the factual limit (AC-1)', () => {
  const error = classifyResponseError(
    400,
    JSON.stringify({ error: 'context length exceeded: maximum is 65536' }),
    new Headers({ authorization: 'Bearer secret' }),
  )
  assert.equal(error.code, CONTEXT_WINDOW_EXCEEDED_CODE)
  assert.equal(parseContextLimit(error.message), 65536)
  assert.match(error.message, /65536 tokens/)
  assert.match(error.message, /Reduce the conversation context/)
  assert.equal(error.message.includes('secret'), false)
})

test('parses common context limit templates inside the allowed range', () => {
  assert.equal(parseContextLimit('prompt too long: maximum context length is 32768 tokens'), 32768)
  assert.equal(parseContextLimit('{"error":"num_ctx exceeds limit: 8192"}'), 8192)
  assert.equal(parseContextLimit('maximum context size: 128000'), 128000)
  assert.equal(parseContextLimit('maximum is 512'), undefined)
  assert.equal(parseContextLimit('maximum is 3_000_000'), undefined)
  assert.equal(isContextLengthText('num_ctx too large'), true)
  assert.equal(isContextLengthText('invalid temperature'), false)
})

test('ordinary 400 is not context-length and never triggers calibration (AC-3)', () => {
  const error = classifyResponseError(400, '{"error":"invalid temperature"}', new Headers())
  assert.notEqual(error.code, CONTEXT_WINDOW_EXCEEDED_CODE)
  assert.equal(parseContextLimit(error.message), undefined)
  assert.equal(isContextLengthText(error.message), false)
})

test('context-length wins over quota wording on a 400 response (#224)', () => {
  for (const message of [
    'context length exceeded: maximum is 65536; limit reached',
    'maximum context length is 32768 tokens; quota exceeded',
  ]) {
    const error = classifyResponseError(400, JSON.stringify({ error: message }), new Headers())
    assert.equal(error.code, CONTEXT_WINDOW_EXCEEDED_CODE, message)
    assert.ok(parseContextLimit(error.message) !== undefined, message)
  }
  const payment = classifyResponseError(402, '{"error":"quota exceeded"}', new Headers())
  assert.equal(payment.code, 'QUOTA')
  const quotaOnly = classifyResponseError(400, '{"error":"usage limit reached"}', new Headers())
  assert.equal(quotaOnly.code, 'QUOTA')
})
