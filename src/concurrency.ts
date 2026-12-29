import { LlmError } from '@deepseek-ai/dsh-llm'

export interface ConcurrencyCounters {
  inFlight: number
  queued: number
}

export interface AcquireOptions {
  maxPerAccount: number
  queueTimeoutMs: number
  signal?: AbortSignal
}

export interface ConcurrencyLease {
  account: string
  release: () => void
}

interface Waiter {
  candidates: readonly string[]
  max: number
  settled: boolean
  resolve: (lease: ConcurrencyLease) => void
  reject: (error: unknown) => void
  timer?: ReturnType<typeof setTimeout>
  detach?: () => void
}

function abortReason(signal: AbortSignal | undefined): unknown {
  if (signal?.reason !== undefined) return signal.reason
  return new DOMException('aborted', 'AbortError')
}

/**
 * Per-account in-flight limiter with a shared FIFO queue. A request takes the
 * first candidate account with a free slot; when every candidate is busy it
 * queues and is woken as soon as any candidate releases a slot.
 */
export class AccountConcurrencyLimiter {
  private readonly active = new Map<string, number>()
  private readonly queueCounts = new Map<string, number>()
  private readonly waiters: Waiter[] = []

  counters(account: string): ConcurrencyCounters {
    return {
      inFlight: this.active.get(account) ?? 0,
      queued: this.queueCounts.get(account) ?? 0,
    }
  }

  acquire(accountIds: readonly string[], options: AcquireOptions): Promise<ConcurrencyLease> {
    const candidates = accountIds.length > 0 ? [...new Set(accountIds)] : ['default']
    const unlimited = !Number.isFinite(options.maxPerAccount) || options.maxPerAccount <= 0
    if (unlimited) {
      const account = candidates[0]!
      this.increment(account)
      return Promise.resolve({ account, release: this.releaseOnce(account) })
    }
    const max = Math.trunc(options.maxPerAccount)
    for (const account of candidates) {
      if ((this.active.get(account) ?? 0) < max) {
        this.increment(account)
        return Promise.resolve({ account, release: this.releaseOnce(account) })
      }
    }
    if (options.signal?.aborted === true) {
      return Promise.reject(abortReason(options.signal))
    }
    return new Promise<ConcurrencyLease>((resolve, reject) => {
      const waiter: Waiter = {
        candidates,
        max,
        settled: false,
        resolve,
        reject,
      }
      for (const account of candidates) this.adjustQueue(account, 1)
      const onAbort = (): void => {
        this.settleWaiter(waiter, () => reject(abortReason(options.signal)))
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      waiter.detach = () => options.signal?.removeEventListener('abort', onAbort)
      const timeoutMs = Math.max(1, Math.trunc(options.queueTimeoutMs))
      waiter.timer = setTimeout(() => {
        this.settleWaiter(waiter, () => reject(new LlmError(
          `Ollama Cloud concurrency queue timed out after ${timeoutMs}ms`,
          'TIMEOUT',
        )))
      }, timeoutMs)
      this.waiters.push(waiter)
    })
  }

  private increment(account: string): void {
    this.active.set(account, (this.active.get(account) ?? 0) + 1)
  }

  private adjustQueue(account: string, delta: number): void {
    const next = (this.queueCounts.get(account) ?? 0) + delta
    if (next <= 0) this.queueCounts.delete(account)
    else this.queueCounts.set(account, next)
  }

  private releaseOnce(account: string): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const current = this.active.get(account) ?? 0
      if (current <= 1) this.active.delete(account)
      else this.active.set(account, current - 1)
      this.drain()
    }
  }

  private settleWaiter(waiter: Waiter, action: () => void): void {
    if (waiter.settled) return
    waiter.settled = true
    const index = this.waiters.indexOf(waiter)
    if (index >= 0) this.waiters.splice(index, 1)
    if (waiter.timer !== undefined) clearTimeout(waiter.timer)
    waiter.detach?.()
    for (const account of waiter.candidates) this.adjustQueue(account, -1)
    action()
  }

  private drain(): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.settled) continue
      const account = waiter.candidates.find((candidate) =>
        (this.active.get(candidate) ?? 0) < waiter.max)
      if (account === undefined) continue
      this.increment(account)
      const lease: ConcurrencyLease = { account, release: this.releaseOnce(account) }
      this.settleWaiter(waiter, () => waiter.resolve(lease))
    }
  }
}
