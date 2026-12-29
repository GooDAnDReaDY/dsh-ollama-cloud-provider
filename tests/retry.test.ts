import assert from 'node:assert/strict'
import test from 'node:test'

import {
  applyRetryAfterJitter,
  capRetryAfter,
  isRetryableStatus,
  parseRetryAfter,
  retryAfterDelay,
  retryDelay,
  retryPolicy,
} from '../src/retry.ts'

test('retry policy is bounded and configurable', () => {
  assert.deepEqual(retryPolicy({}), { maxRetries: 0, baseDelayMs: 250, maxDelayMs: 2000, jitter: 0.2 })
  assert.equal(retryPolicy({ retryMaxRetries: 3, retryBaseDelayMs: 100, retryMaxDelayMs: 500 }).maxRetries, 3)
  assert.equal(retryPolicy({ retryJitter: 2 }).jitter, 0.2)
  assert.equal(isRetryableStatus(429), true)
  assert.equal(isRetryableStatus(503), true)
  assert.equal(isRetryableStatus(401), false)
})

test('backoff grows and stays within jitter bounds', () => {
  const policy = retryPolicy({ retryMaxRetries: 3, retryBaseDelayMs: 100, retryMaxDelayMs: 500, retryJitter: 0 })
  assert.equal(retryDelay(0, policy, () => 0), 100)
  assert.equal(retryDelay(1, policy, () => 0), 200)
  assert.equal(retryDelay(5, policy, () => 0), 500)
  assert.equal(retryDelay(0, { ...policy, jitter: 1 }, () => 0.5), 100)
})

test('parses Retry-After seconds and HTTP-date and rejects invalid values (#201)', () => {
  const now = Date.parse('2026-12-29T00:00:00.000Z')
  assert.equal(parseRetryAfter('45', now), 45_000)
  assert.equal(parseRetryAfter('1.5', now), 1_500)
  assert.equal(parseRetryAfter('Tue, 29 Dec 2026 00:01:00 GMT', now), 60_000)
  assert.equal(parseRetryAfter('Tue, 29 Dec 2026 00:00:00 GMT', now), 0)
  assert.equal(parseRetryAfter('invalid', now), undefined)
  assert.equal(parseRetryAfter('-5', now), undefined)
  assert.equal(parseRetryAfter('', now), undefined)
  assert.equal(parseRetryAfter(null, now), undefined)
})

test('Retry-After honors cap and jitter without NaN (#201)', () => {
  assert.equal(capRetryAfter(600_000, 300_000), 300_000)
  assert.equal(capRetryAfter(Number.NaN, 300_000), 0)
  assert.equal(applyRetryAfterJitter(1_000, 0.15, () => 0), 850)
  assert.equal(applyRetryAfterJitter(1_000, 0.15, () => 1), 1_150)
  assert.equal(applyRetryAfterJitter(Number.NaN), 0)
  assert.equal(retryAfterDelay('45', { capMs: 300_000, jitter: 0.15, random: () => 0.5 }), 45_000)
  assert.equal(
    retryAfterDelay('600', { capMs: 300_000, jitter: 0, random: () => 0.5 }),
    300_000,
  )
  assert.equal(retryAfterDelay('invalid', { capMs: 300_000, jitter: 0 }), undefined)
})
