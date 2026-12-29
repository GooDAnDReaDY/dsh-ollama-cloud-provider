export interface RetryPolicy {
  readonly maxRetries: number
  readonly baseDelayMs: number
  readonly maxDelayMs: number
  readonly jitter: number
}

export function retryPolicy(value: {
  retryMaxRetries?: number
  retryBaseDelayMs?: number
  retryMaxDelayMs?: number
  retryJitter?: number
}): RetryPolicy {
  const integer = (number: unknown, fallback: number): number =>
    typeof number === 'number' && Number.isInteger(number) && number >= 0 ? number : fallback
  const jitter = typeof value.retryJitter === 'number' && value.retryJitter >= 0 && value.retryJitter <= 1
    ? value.retryJitter
    : 0.2
  const baseDelayMs = integer(value.retryBaseDelayMs, 250)
  return {
    maxRetries: integer(value.retryMaxRetries, 0),
    baseDelayMs,
    maxDelayMs: Math.max(baseDelayMs, integer(value.retryMaxDelayMs, 2000)),
    jitter,
  }
}

export function retryDelay(attempt: number, policy: RetryPolicy, random = Math.random): number {
  const exponential = policy.baseDelayMs * 2 ** Math.max(0, attempt)
  const capped = Math.min(policy.maxDelayMs, exponential)
  const spread = capped * policy.jitter
  return Math.max(0, Math.round(capped - spread + random() * spread * 2))
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

/**
 * Parse a Retry-After header in both RFC 9110 forms: delay-seconds or an
 * HTTP-date. Invalid, negative and empty values return undefined so callers
 * fall back to their own backoff.
 */
export function parseRetryAfter(raw: string | null | undefined, now = Date.now()): number | undefined {
  if (raw === null || raw === undefined) return undefined
  const value = raw.trim()
  if (value === '') return undefined
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const seconds = Number(value)
    if (!Number.isFinite(seconds) || seconds < 0) return undefined
    return Math.trunc(seconds * 1000)
  }
  if (!/[A-Za-z]{3}/.test(value)) return undefined
  const at = Date.parse(value)
  if (!Number.isFinite(at)) return undefined
  return Math.max(0, at - now)
}

/** Bound a provider-requested delay before jitter is applied. */
export function capRetryAfter(delayMs: number, capMs: number): number {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return 0
  return Math.min(delayMs, Math.max(0, capMs))
}

/** Spread a Retry-After delay by ±jitter to avoid a synchronized retry herd. */
export function applyRetryAfterJitter(delayMs: number, jitter = 0.15, random = Math.random): number {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return 0
  const spread = delayMs * jitter
  return Math.max(0, Math.round(delayMs - spread + random() * spread * 2))
}

/** Provider Retry-After with cap and jitter, or undefined when absent/invalid. */
export function retryAfterDelay(
  raw: string | null | undefined,
  options: { capMs: number; jitter?: number; now?: number; random?: () => number },
): number | undefined {
  const parsed = parseRetryAfter(raw, options.now)
  if (parsed === undefined) return undefined
  const capped = capRetryAfter(parsed, options.capMs)
  return applyRetryAfterJitter(capped, options.jitter ?? 0.15, options.random)
}
