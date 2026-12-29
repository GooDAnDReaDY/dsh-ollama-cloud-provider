export type CircuitState = 'closed' | 'open' | 'half-open'

export interface CircuitBreakerOptions {
  enabled?: boolean
  /** Consecutive upstream failures that open the circuit. */
  failureThreshold?: number
  /** Only failures inside this window count as consecutive. */
  failureWindowMs?: number
  /** Initial open duration before a half-open probe is allowed. */
  openDurationMs?: number
  /** Upper bound for the exponential open backoff. */
  maxOpenDurationMs?: number
  now?: () => number
}

export interface CircuitSnapshot {
  state: CircuitState
  consecutiveFailures: number
  openUntil: number | null
  retryAfterSec: number
}

const DEFAULTS = {
  failureThreshold: 5,
  failureWindowMs: 60_000,
  openDurationMs: 30_000,
  maxOpenDurationMs: 120_000,
}

/**
 * Provider-wide circuit breaker: closed -> open after consecutive upstream
 * failures, one half-open probe after the open window, then closed on success
 * or open again with exponential backoff on failure. Only upstream failures
 * count; client errors and user aborts never open the circuit.
 */
export class CircuitBreaker {
  private enabled: boolean
  private failureThreshold: number
  private failureWindowMs: number
  private openDurationMs: number
  private maxOpenDurationMs: number
  private readonly now: () => number
  private state: CircuitState = 'closed'
  private failures: number[] = []
  private openUntil = 0
  private currentOpenMs: number
  private probeInFlight = false

  constructor(options: CircuitBreakerOptions = {}) {
    this.now = options.now ?? Date.now
    this.enabled = options.enabled !== false
    this.failureThreshold = positiveInteger(options.failureThreshold, DEFAULTS.failureThreshold)
    this.failureWindowMs = positiveInteger(options.failureWindowMs, DEFAULTS.failureWindowMs)
    this.openDurationMs = positiveInteger(options.openDurationMs, DEFAULTS.openDurationMs)
    this.maxOpenDurationMs = positiveInteger(
      options.maxOpenDurationMs,
      Math.max(DEFAULTS.maxOpenDurationMs, this.openDurationMs),
    )
    this.currentOpenMs = this.openDurationMs
  }

  /** Apply live config changes; disabling closes the circuit immediately. */
  configure(options: Omit<CircuitBreakerOptions, 'now'>): void {
    this.enabled = options.enabled !== false
    this.failureThreshold = positiveInteger(options.failureThreshold, DEFAULTS.failureThreshold)
    this.failureWindowMs = positiveInteger(options.failureWindowMs, DEFAULTS.failureWindowMs)
    this.openDurationMs = positiveInteger(options.openDurationMs, DEFAULTS.openDurationMs)
    this.maxOpenDurationMs = Math.max(this.openDurationMs, positiveInteger(
      options.maxOpenDurationMs,
      DEFAULTS.maxOpenDurationMs,
    ))
    if (!this.enabled) this.reset()
  }

  /** Whether a request may run now; reserves the single half-open probe. */
  allow(): boolean {
    if (!this.enabled) return true
    const now = this.now()
    if (this.state === 'closed') return true
    if (this.state === 'open') {
      if (now < this.openUntil) return false
      this.state = 'half-open'
      this.probeInFlight = true
      return true
    }
    if (this.probeInFlight) return false
    this.probeInFlight = true
    return true
  }

  /** A request completed successfully. */
  onSuccess(): void {
    if (!this.enabled) return
    this.state = 'closed'
    this.failures = []
    this.openUntil = 0
    this.currentOpenMs = this.openDurationMs
    this.probeInFlight = false
  }

  /** A request ended with an upstream failure (5xx gateway/network/timeout). */
  onUpstreamFailure(): void {
    if (!this.enabled) return
    const now = this.now()
    this.probeInFlight = false
    if (this.state === 'half-open') {
      this.open(now, Math.min(this.maxOpenDurationMs, this.currentOpenMs * 2))
      return
    }
    this.failures = this.failures.filter((at) => now - at < this.failureWindowMs)
    this.failures.push(now)
    if (this.failures.length >= this.failureThreshold) {
      this.open(now, this.openDurationMs)
    }
  }

  /** The request was cancelled or failed for a non-upstream reason. */
  onIgnored(): void {
    if (!this.enabled) return
    if (this.state === 'half-open') this.probeInFlight = false
  }

  reset(): void {
    this.state = 'closed'
    this.failures = []
    this.openUntil = 0
    this.currentOpenMs = this.openDurationMs
    this.probeInFlight = false
  }

  snapshot(): CircuitSnapshot {
    const now = this.now()
    if (this.state === 'open' && now >= this.openUntil) {
      this.state = 'half-open'
    }
    const consecutiveFailures = this.failures.filter((at) => now - at < this.failureWindowMs).length
    if (this.state === 'closed') {
      return { state: 'closed', consecutiveFailures, openUntil: null, retryAfterSec: 0 }
    }
    const remaining = this.state === 'open' ? Math.max(0, this.openUntil - now) : 0
    return {
      state: this.state,
      consecutiveFailures,
      openUntil: this.state === 'open' ? this.openUntil : null,
      retryAfterSec: Math.ceil(remaining / 1000),
    }
  }

  private open(now: number, durationMs: number): void {
    this.state = 'open'
    this.currentOpenMs = Math.min(this.maxOpenDurationMs, Math.max(this.openDurationMs, durationMs))
    this.openUntil = now + this.currentOpenMs
    this.failures = []
    this.probeInFlight = false
  }
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback
}
