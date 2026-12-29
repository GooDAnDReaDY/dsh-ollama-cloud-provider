import assert from 'node:assert/strict'
import test from 'node:test'

import { AccountConcurrencyLimiter } from '../src/concurrency.ts'

test('spreads concurrent requests across accounts and queues when saturated (#205)', async () => {
  const limiter = new AccountConcurrencyLimiter()
  const first = await limiter.acquire(['a', 'b'], { maxPerAccount: 1, queueTimeoutMs: 1_000 })
  assert.equal(first.account, 'a')
  const second = await limiter.acquire(['a', 'b'], { maxPerAccount: 1, queueTimeoutMs: 1_000 })
  assert.equal(second.account, 'b')
  assert.deepEqual(limiter.counters('a'), { inFlight: 1, queued: 0 })
  assert.deepEqual(limiter.counters('b'), { inFlight: 1, queued: 0 })

  let thirdResolved = false
  const third = limiter.acquire(['a', 'b'], { maxPerAccount: 1, queueTimeoutMs: 1_000 })
    .then((lease) => { thirdResolved = true; return lease })
  assert.deepEqual(limiter.counters('a'), { inFlight: 1, queued: 1 })
  assert.deepEqual(limiter.counters('b'), { inFlight: 1, queued: 1 })
  assert.equal(thirdResolved, false)

  first.release()
  first.release()
  const thirdLease = await third
  assert.equal(thirdResolved, true)
  assert.equal(thirdLease.account, 'a')
  assert.deepEqual(limiter.counters('a'), { inFlight: 1, queued: 0 })
  assert.deepEqual(limiter.counters('b'), { inFlight: 1, queued: 0 })

  second.release()
  thirdLease.release()
  assert.deepEqual(limiter.counters('a'), { inFlight: 0, queued: 0 })
  assert.deepEqual(limiter.counters('b'), { inFlight: 0, queued: 0 })
})

test('aborting a queued request removes it without taking a slot (#205)', async () => {
  const limiter = new AccountConcurrencyLimiter()
  const held = await limiter.acquire(['a'], { maxPerAccount: 1, queueTimeoutMs: 1_000 })
  const controller = new AbortController()
  const queued = limiter.acquire(['a'], {
    maxPerAccount: 1,
    queueTimeoutMs: 1_000,
    signal: controller.signal,
  })
  assert.deepEqual(limiter.counters('a'), { inFlight: 1, queued: 1 })
  controller.abort()
  await assert.rejects(queued, (error: unknown) =>
    (error as { name?: string } | null | undefined)?.name === 'AbortError')
  assert.deepEqual(limiter.counters('a'), { inFlight: 1, queued: 0 })
  held.release()
  assert.deepEqual(limiter.counters('a'), { inFlight: 0, queued: 0 })
})

test('queue timeout rejects with TIMEOUT and releases the queue counter (#205)', async () => {
  const limiter = new AccountConcurrencyLimiter()
  const held = await limiter.acquire(['a'], { maxPerAccount: 1, queueTimeoutMs: 1_000 })
  const queued = limiter.acquire(['a'], { maxPerAccount: 1, queueTimeoutMs: 10 })
  await assert.rejects(queued, (error: unknown) =>
    error instanceof Error && 'code' in error && error.code === 'TIMEOUT')
  assert.deepEqual(limiter.counters('a'), { inFlight: 1, queued: 0 })
  held.release()
  assert.deepEqual(limiter.counters('a'), { inFlight: 0, queued: 0 })
})

test('disabled limiter never queues and still tracks in-flight counts (#205)', async () => {
  const limiter = new AccountConcurrencyLimiter()
  const first = await limiter.acquire(['a', 'b'], { maxPerAccount: 0, queueTimeoutMs: 1_000 })
  const second = await limiter.acquire(['a', 'b'], { maxPerAccount: 0, queueTimeoutMs: 1_000 })
  assert.equal(first.account, 'a')
  assert.equal(second.account, 'a')
  assert.deepEqual(limiter.counters('a'), { inFlight: 2, queued: 0 })
  first.release()
  second.release()
  assert.deepEqual(limiter.counters('a'), { inFlight: 0, queued: 0 })
})
