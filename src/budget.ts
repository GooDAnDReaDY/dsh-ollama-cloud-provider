import type { ModelPriceOverride, ResolvedBudgetGuardrails } from './config.ts'
import { estimateCost } from './pricing.ts'

export type BudgetMetric = 'dailyTokens' | 'dailySpendUsd' | 'sessionTokens'

const MAX_TRACKED_SESSIONS = 500

export interface BudgetCheckInput {
  readonly at?: number
  readonly sessionId?: string
}

export interface BudgetUsageInput extends BudgetCheckInput {
  readonly model?: string
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly tokens?: number
  readonly local?: boolean
  readonly priceOverrides?: Readonly<Record<string, ModelPriceOverride>>
}

export interface BudgetViolation {
  readonly metric: BudgetMetric
  readonly current: number
  readonly limit: number
  readonly message: string
}

export interface BudgetDecision {
  readonly allowed: boolean
  readonly violation?: BudgetViolation
  readonly warnings: string[]
}

export interface BudgetSnapshot {
  readonly day: string
  readonly dailyTokens: number
  readonly dailySpendUsd: number
  readonly sessionTokens: number
  readonly sessionId: string
  readonly limits: ResolvedBudgetGuardrails
  readonly warnings: string[]
}

function localDay(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Per-adapter accounting for soft/hard budget guardrails. Usage lives in
 * memory, resets by local calendar day, and warnings are deduplicated per
 * day/session threshold so long agent sessions do not spam the same notice.
 */
export class BudgetTracker {
  private day = ''
  private dailyTokens = 0
  private dailySpendUsd = 0
  private readonly sessions = new Map<string, number>()
  private readonly notified = new Set<string>()
  private recentWarnings: string[] = []

  private roll(at: number): void {
    const next = localDay(at)
    if (this.day === next) return
    this.day = next
    this.dailyTokens = 0
    this.dailySpendUsd = 0
    this.recentWarnings = []
    for (const key of [...this.notified]) {
      if (key.startsWith('day:') && !key.startsWith(`day:${next}:`)) this.notified.delete(key)
    }
  }

  private sessionTokens(sessionId: string): number {
    return this.sessions.get(sessionId) ?? 0
  }

  private addSessionTokens(sessionId: string, tokens: number): void {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) {
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, existing + tokens)
      return
    }
    while (this.sessions.size >= MAX_TRACKED_SESSIONS) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.sessions.delete(oldest)
      this.notified.delete(`session:${oldest}`)
    }
    this.sessions.set(sessionId, tokens)
  }

  private violation(
    config: ResolvedBudgetGuardrails,
    sessionId: string,
  ): BudgetViolation | undefined {
    if (config.dailyTokenLimit !== undefined && this.dailyTokens >= config.dailyTokenLimit) {
      return {
        metric: 'dailyTokens',
        current: this.dailyTokens,
        limit: config.dailyTokenLimit,
        message: `daily tokens ${Math.trunc(this.dailyTokens)} reached limit ${Math.trunc(config.dailyTokenLimit)}`,
      }
    }
    if (config.dailySpendUsdLimit !== undefined && this.dailySpendUsd >= config.dailySpendUsdLimit) {
      return {
        metric: 'dailySpendUsd',
        current: this.dailySpendUsd,
        limit: config.dailySpendUsdLimit,
        message: `estimated daily spend $${this.dailySpendUsd.toFixed(2)} reached limit $${config.dailySpendUsdLimit.toFixed(2)}`,
      }
    }
    const session = this.sessionTokens(sessionId)
    if (config.sessionTokenLimit !== undefined && session >= config.sessionTokenLimit) {
      return {
        metric: 'sessionTokens',
        current: session,
        limit: config.sessionTokenLimit,
        message: `session tokens ${Math.trunc(session)} reached limit ${Math.trunc(config.sessionTokenLimit)}`,
      }
    }
    return undefined
  }

  private collectWarnings(
    config: ResolvedBudgetGuardrails,
    at: number,
    sessionId: string,
  ): string[] {
    this.roll(at)
    const emitted: string[] = []
    const note = (key: string, message: string): void => {
      if (this.notified.has(key)) return
      this.notified.add(key)
      emitted.push(message)
      this.recentWarnings = [...this.recentWarnings.slice(-9), message]
    }
    if (config.dailyTokenLimit !== undefined && this.dailyTokens >= config.dailyTokenLimit) {
      note(
        `day:${this.day}:dailyTokens`,
        `Ollama Cloud budget guardrail: daily tokens ${Math.trunc(this.dailyTokens)} reached limit ${Math.trunc(config.dailyTokenLimit)}`,
      )
    }
    if (config.dailySpendUsdLimit !== undefined && this.dailySpendUsd >= config.dailySpendUsdLimit) {
      note(
        `day:${this.day}:dailySpendUsd`,
        `Ollama Cloud budget guardrail: estimated daily spend $${this.dailySpendUsd.toFixed(2)} reached limit $${config.dailySpendUsdLimit.toFixed(2)} (estimated)`,
      )
    }
    const session = this.sessionTokens(sessionId)
    if (config.sessionTokenLimit !== undefined && session >= config.sessionTokenLimit) {
      note(
        `session:${sessionId}`,
        `Ollama Cloud budget guardrail: session tokens ${Math.trunc(session)} reached limit ${Math.trunc(config.sessionTokenLimit)}`,
      )
    }
    return emitted
  }

  /** Check whether a new request may start before any network call. */
  checkBeforeRequest(config: ResolvedBudgetGuardrails, input: BudgetCheckInput = {}): BudgetDecision {
    const at = input.at ?? Date.now()
    const sessionId = input.sessionId ?? 'default'
    this.roll(at)
    const warnings = this.collectWarnings(config, at, sessionId)
    const violation = this.violation(config, sessionId)
    if (config.hardLimitAction === 'block' && violation !== undefined) {
      return { allowed: false, violation, warnings }
    }
    return { allowed: true, warnings }
  }

  /** Record completed usage and return newly deduplicated threshold warnings. */
  recordUsage(config: ResolvedBudgetGuardrails, input: BudgetUsageInput): { warnings: string[] } {
    const at = input.at ?? Date.now()
    const sessionId = input.sessionId ?? 'default'
    this.roll(at)
    const inputTokens = nonNegative(input.inputTokens)
    const outputTokens = nonNegative(input.outputTokens)
    const cacheReadTokens = nonNegative(input.cacheReadTokens)
    const tokens = nonNegative(input.tokens) || inputTokens + outputTokens + cacheReadTokens
    this.dailyTokens += tokens
    this.addSessionTokens(sessionId, tokens)
    const spend = input.local === true
      ? 0
      : estimateCost({
          model: input.model ?? '',
          inputTokens,
          outputTokens,
          cacheReadTokens,
          priceOverrides: input.priceOverrides ?? {},
          at,
        }).usd
    this.dailySpendUsd += nonNegative(spend)
    return { warnings: this.collectWarnings(config, at, sessionId) }
  }

  snapshot(
    config: ResolvedBudgetGuardrails,
    input: BudgetCheckInput = {},
  ): BudgetSnapshot {
    const at = input.at ?? Date.now()
    const sessionId = input.sessionId ?? 'default'
    this.roll(at)
    return {
      day: this.day,
      dailyTokens: this.dailyTokens,
      dailySpendUsd: this.dailySpendUsd,
      sessionTokens: this.sessionTokens(sessionId),
      sessionId,
      limits: config,
      warnings: [...this.recentWarnings],
    }
  }

  reset(): void {
    this.day = ''
    this.dailyTokens = 0
    this.dailySpendUsd = 0
    this.sessions.clear()
    this.notified.clear()
    this.recentWarnings = []
  }
}

export function budgetBlockMessage(violation: BudgetViolation): string {
  const guidance = 'Increase or disable the limit in plugin settings to continue.'
  return `Ollama Cloud budget guardrail blocked the request before sending: ${violation.message} (current ${violation.metric === 'dailySpendUsd' ? `$${violation.current.toFixed(2)}` : Math.trunc(violation.current)}, limit ${violation.metric === 'dailySpendUsd' ? `$${violation.limit.toFixed(2)}` : Math.trunc(violation.limit)}). ${guidance}`
}
