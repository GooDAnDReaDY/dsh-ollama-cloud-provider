import assert from 'node:assert/strict'
import test from 'node:test'

import { CircuitBreaker } from '../src/circuit-breaker.ts'

test('opens after consecutive upstream failures and recovers through half-open (#201)', () => {
  let now = 1_000
  const breaker = new CircuitBreaker({
    failureThreshold: 5,
    failureWindowMs: 60_000,
    openDurationMs: 30_000,
    maxOpenDurationMs: 120_000,
    now: () => now,
  })
  for (let index = 0; index < 5; index += 1) {
    assert.equal(breaker.allow(), true)
    breaker.onUpstreamFailure()
  }
  assert.equal(breaker.snapshot().state, 'open')
  assert.equal(breaker.snapshot().retryAfterSec, 30)
  assert.equal(breaker.allow(), false)
  assert.equal(breaker.allow(), false)

  now += 30_000
  assert.equal(breaker.allow(), true)
  assert.equal(breaker.allow(), false)
  breaker.onUpstreamFailure()
  assert.equal(breaker.snapshot().state, 'open')
  assert.equal(breaker.snapshot().retryAfterSec, 60)

  now += 60_000
  assert.equal(breaker.allow(), true)
  breaker.onSuccess()
  assert.equal(breaker.snapshot().state, 'closed')
  assert.equal(breaker.snapshot().retryAfterSec, 0)
  assert.equal(breaker.allow(), true)
})

test('ignores client errors and aborts and resets cleanly (#201)', () => {
  let now = 0
  const breaker = new CircuitBreaker({ failureThreshold: 2, now: () => now })
  for (let index = 0; index < 10; index += 1) {
    breaker.allow()
    breaker.onIgnored()
  }
  assert.equal(breaker.snapshot().state, 'closed')

  breaker.allow()
  breaker.onUpstreamFailure()
  now += 1_000
  breaker.allow()
  breaker.onUpstreamFailure()
  assert.equal(breaker.snapshot().state, 'open')
  breaker.reset()
  assert.equal(breaker.snapshot().state, 'closed')
  assert.equal(breaker.snapshot().consecutiveFailures, 0)
})

test('prunes failures outside the window and respects the disabled switch', () => {
  let now = 0
  const breaker = new CircuitBreaker({ failureThreshold: 2, failureWindowMs: 1_000, now: () => now })
  breaker.allow()
  breaker.onUpstreamFailure()
  now += 1_500
  breaker.allow()
  breaker.onUpstreamFailure()
  assert.equal(breaker.snapshot().state, 'closed')

  const disabled = new CircuitBreaker({ enabled: false, failureThreshold: 1, now: () => now })
  disabled.allow()
  disabled.onUpstreamFailure()
  assert.equal(disabled.allow(), true)
  assert.equal(disabled.snapshot().state, 'closed')
})
