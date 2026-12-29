import type { FallbackChain, ResolvedConfig, TransportId } from './config.ts'

function trim(url: string): string {
  return url.replace(/\/+$/, '')
}

export function rootFor(config: ResolvedConfig): string {
  return trim(config.apiBase)
}

export function modelsUrlFor(config: ResolvedConfig): string {
  return `${rootFor(config)}/v1/models`
}

export function tagsUrlFor(config: ResolvedConfig): string {
  return `${rootFor(config)}/api/tags`
}

/** Endpoint for one model and one wire protocol. */
export function endpointFor(transport: TransportId, config: ResolvedConfig): string {
  return transport === 'openai-chat'
    ? `${trim(config.openAiBase)}/chat/completions`
    : `${rootFor(config)}/api/chat`
}

function glob(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i')
}

/** First enabled chain whose pattern matches the requested model. */
export function matchFallbackChain(
  model: string,
  chains: readonly FallbackChain[],
): readonly string[] {
  for (const chain of chains) {
    if (chain.enabled === false) continue
    if (chain.pattern === '' || chain.fallbacks.length === 0) continue
    if (glob(chain.pattern).test(model)) {
      const lower = model.toLowerCase()
      return chain.fallbacks.filter((id) => id.toLowerCase() !== lower)
    }
  }
  return []
}

export interface HealthSample {
  readonly at: number
  readonly ok: boolean
  readonly ttftMs?: number
}

export interface AccountHealthMetrics {
  readonly samples?: readonly HealthSample[]
  readonly errorRate?: number
  readonly ttftMs?: number | null
}

export interface AccountHealthSnapshot {
  readonly samples: number
  readonly errorRate: number
  readonly ttftMs: number | null
  readonly lastSuccessAt: number | null
  readonly score: number
}

export const HEALTH_WINDOW_MAX_SAMPLES = 20
export const HEALTH_WINDOW_MS = 15 * 60_000
const HEALTH_HALF_LIFE_MS = 5 * 60_000
export const COLD_START_SCORE = 100
export const STICKY_DEGRADE_THRESHOLD = 50
const MAX_TRACKED_ACCOUNTS = 100

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function decayedStats(samples: readonly HealthSample[], now: number): {
  errorRate: number
  ttftMs: number | null
  count: number
} {
  let weight = 0
  let errors = 0
  let ttftWeight = 0
  let ttftSum = 0
  let count = 0
  for (const sample of samples) {
    if (!Number.isFinite(sample.at)) continue
    const age = now - sample.at
    if (age > HEALTH_WINDOW_MS || age < -60_000) continue
    const w = 0.5 ** (Math.max(0, age) / HEALTH_HALF_LIFE_MS)
    weight += w
    count += 1
    if (!sample.ok) {
      errors += w
      continue
    }
    if (sample.ttftMs !== undefined && Number.isFinite(sample.ttftMs) && sample.ttftMs >= 0) {
      ttftWeight += w
      ttftSum += sample.ttftMs * w
    }
  }
  if (weight === 0) return { errorRate: 0, ttftMs: null, count: 0 }
  return {
    errorRate: errors / count,
    ttftMs: ttftWeight > 0 ? ttftSum / ttftWeight : null,
    count,
  }
}

/**
 * Deterministic health rating in 0..100. Accounts without history get the
 * neutral cold-start score; errors and slow TTFT lower the score.
 */
export function scoreAccount(metrics: AccountHealthMetrics, now = Date.now()): number {
  if (metrics.samples !== undefined && metrics.samples.length > 0) {
    const stats = decayedStats(metrics.samples, now)
    if (stats.count > 0) {
      const latencyPenalty = stats.ttftMs === null ? 0 : clamp((stats.ttftMs - 500) / 100, 0, 40)
      return clamp(100 - 60 * stats.errorRate - latencyPenalty, 0, 100)
    }
    return COLD_START_SCORE
  }
  if (metrics.errorRate === undefined && metrics.ttftMs === undefined) return COLD_START_SCORE
  const errorPenalty = 60 * clamp(metrics.errorRate ?? 0, 0, 1)
  const ttft = metrics.ttftMs
  const latencyPenalty = typeof ttft === 'number' && Number.isFinite(ttft) && ttft > 500
    ? clamp((ttft - 500) / 100, 0, 40)
    : 0
  return clamp(100 - errorPenalty - latencyPenalty, 0, 100)
}

export class AccountHealthTracker {
  private readonly samples = new Map<string, HealthSample[]>()
  private readonly successAt = new Map<string, number>()

  record(accountId: string, sample: HealthSample): void {
    if (accountId === '' || !Number.isFinite(sample.at)) return
    let list = this.samples.get(accountId)
    if (list === undefined) {
      if (this.samples.size >= MAX_TRACKED_ACCOUNTS) {
        const oldest = this.samples.keys().next().value
        if (oldest !== undefined) {
          this.samples.delete(oldest)
          this.successAt.delete(oldest)
        }
      }
      list = []
      this.samples.set(accountId, list)
    }
    list.push({ ...sample })
    const cutoff = sample.at - HEALTH_WINDOW_MS
    let drop = 0
    while (drop < list.length && list.length - drop > HEALTH_WINDOW_MAX_SAMPLES) drop += 1
    while (drop < list.length && (list[drop]?.at ?? 0) < cutoff) drop += 1
    if (drop > 0) list.splice(0, drop)
    if (sample.ok) this.successAt.set(accountId, sample.at)
  }

  snapshot(accountId: string, now = Date.now()): AccountHealthSnapshot {
    const list = this.samples.get(accountId) ?? []
    const stats = decayedStats(list, now)
    return {
      samples: stats.count,
      errorRate: stats.errorRate,
      ttftMs: stats.ttftMs,
      lastSuccessAt: this.successAt.get(accountId) ?? null,
      score: scoreAccount({ samples: list }, now),
    }
  }

  score(accountId: string, now = Date.now()): number {
    return this.snapshot(accountId, now).score
  }

  reset(): void {
    this.samples.clear()
    this.successAt.clear()
  }
}
