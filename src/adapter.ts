import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  attributionHeaders,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'

import { probeAccountKeys, type AccountProbeRow } from './account-probe.ts'
import { matchModelAccount, orderKeysForModel } from './account-rules.ts'
import { bestEffortFailed } from './best-effort.ts'
import { BudgetTracker, budgetBlockMessage, type BudgetSnapshot } from './budget.ts'
import { createAttemptBudget } from './attempt.ts'
import { recordCalibratedContextWindow } from './catalog-cache.ts'
import { CircuitBreaker, type CircuitSnapshot } from './circuit-breaker.ts'
import { AccountConcurrencyLimiter, type ConcurrencyCounters } from './concurrency.ts'
import {
  describeModel,
  effectiveMaxTokens,
  effectiveModel,
  refreshCatalog,
  sortForPicker,
  type EffectiveModel,
} from './catalog.ts'
import type { ResolvedConfig, TransportId } from './config.ts'
import type { KeyResolver, ResolvedKey } from './credentials.ts'
import { localModelsFor } from './discovery.ts'
import { classifyResponseError, parseContextLimit } from './errors.ts'
import { effectiveNumCtx } from './context-override.ts'
import { hasImages, resolveImages, type ImageMap } from './images.ts'
import { buildChatBody, buildNativeBody } from './messages.ts'
import { applyRetryAfterJitter, isRetryableStatus, retryAfterDelay, retryDelay, retryPolicy } from './retry.ts'
import { redactText, sanitizeDiagnosticsText } from './sanitize.ts'
import { PROVIDER } from './provider-ids.ts'
import { recordRequest as defaultRecordRequest, type RequestOutcome } from './request-log.ts'
import {
  AccountHealthTracker,
  STICKY_DEGRADE_THRESHOLD,
  endpointFor,
  matchFallbackChain,
  type AccountHealthSnapshot,
} from './routing.ts'
import { limitToolsDetailed, toolCapWarning } from './tools.ts'
import { parseNativeStream } from './transports/native.ts'
import { parseChatStream } from './transports/openai-chat.ts'

export type RoutingReason = 'rule' | 'sticky' | 'pinned' | 'default' | 'rotation' | 'adaptive'

export interface RoutingTraceEntry {
  readonly at: number
  readonly provider: string
  readonly model: string
  readonly account: string
  readonly reason: RoutingReason
  readonly fallback: boolean
  readonly ok: boolean
  readonly error?: string
}

export interface ModelPingOptions {
  readonly modelId: string
  readonly accountId?: string
  readonly transport?: TransportId
}

export interface ModelPingResult {
  readonly ok: boolean
  readonly modelId: string
  readonly accountLabel: string
  readonly transport: TransportId
  readonly ttftMs: number | null
  readonly totalMs: number
  readonly httpStatus: number
  readonly errorSummary?: string
}

export interface ToolBudgetSnapshot {
  readonly toolsTotal: number
  readonly toolsSent: number
  readonly toolsDroppedCount: number
  readonly toolsDroppedSample: string[]
}

export interface OllamaCloudAdapterDeps {
  readonly config: () => ResolvedConfig
  readonly resolveKey: KeyResolver
  readonly resolveKeys?: (provider: string) => Promise<readonly ResolvedKey[]>
  readonly resolveAttachments?: () => AttachmentStore | undefined
  readonly fetchImpl?: typeof fetch
  /** Test seam; defaults to the local append-only request log. */
  readonly recordRequest?: (
    provider: string,
    model: string,
    purpose?: string,
    account?: string,
    reason?: string,
    outcome?: RequestOutcome,
  ) => void
  /** Test seam; defaults to ~/.dsh/storages/dsh-ollama/cooldowns.json. */
  readonly cooldownPath?: string
  /** Test seam; defaults to ~/.dsh/storages/dsh-ollama/sticky.json. */
  readonly stickyPath?: string
  /** Receives a one-time warning when the provider tool limit drops tools. */
  readonly warn?: (message: string) => void
  /** Optional host notification sink for budget guardrail warnings. */
  readonly notify?: (message: string, level?: 'warn' | 'error') => void
  /** Diagnostic tool-call repair logging without prompt content. */
  readonly debug?: (message: string) => void
  /** Test seam for the account probe timeout. */
  readonly probeTimeoutMs?: number
  /** Test seam for the single-model ping timeout. */
  readonly pingTimeoutMs?: number
  /** Test seam for the circuit breaker clock. */
  readonly now?: () => number
}

type BreakerOutcome = 'success' | 'upstream' | 'ignored'

type RecordRequestFn = (
  provider: string,
  model: string,
  purpose?: string,
  account?: string,
  reason?: string,
  outcome?: RequestOutcome,
) => void

type ModelAttemptOutcome = { readonly kind: 'success' } | {
  readonly kind: 'failed'
  readonly error: LlmError
  readonly streamed: boolean
  readonly eligibleFallback: boolean
  readonly lastAccount: string
  readonly transportUsed: TransportId
}

interface RunModelContext {
  readonly options: GenerateOptions
  readonly requestedModel: string
  readonly modelId: string
  readonly isFallback: boolean
  readonly fallbackReason: string | undefined
  readonly config: ResolvedConfig
  readonly baseKeys: readonly ResolvedKey[]
  readonly images: ImageMap | undefined
  readonly bodyOptions: GenerateOptions
  readonly record: RecordRequestFn
  readonly breakerState: BreakerRunState
  readonly contextState: { retried: boolean }
  readonly runStartedAt: number
  readonly transportOverride?: TransportId
  readonly transportFallback: boolean
  readonly toolBudget: ToolBudgetSnapshot
}

const FALLBACK_ELIGIBLE_CODES = new Set([
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'QUOTA',
  'MODEL_UNSUPPORTED',
])

interface BreakerRunState {
  outcome: BreakerOutcome | undefined
}

const RETRY_AFTER_CAP_MS = 5 * 60_000
const TRANSPORT_FALLBACK_TTL_MS = 30 * 60_000
const TRANSPORT_FALLBACK_STATUSES = new Set([500, 502, 422])

function alternateTransport(transport: TransportId): TransportId {
  return transport === 'native' ? 'openai-chat' : 'native'
}

function failureCode(error: LlmError): string {
  if (error.code === 'TIMEOUT') {
    if (error.message.includes('first_chunk_timeout')) return 'first_chunk_timeout'
    if (error.message.includes('idle_chunk_timeout')) return 'idle_chunk_timeout'
  }
  return error.code
}

function storagePath(file: string): string {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'storages', 'dsh-ollama', file)
}

function effortName(id: string): string {
  if (id === 'off' || id === 'none') return 'Off'
  return id.charAt(0).toUpperCase() + id.slice(1)
}

async function atomicWriteFile(filePath: string, data: string): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.${basename(filePath)}.${randomUUID()}.tmp`)
  try {
    await writeFile(tmp, data, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, filePath)
  } catch (error) {
    await rm(tmp, { force: true }).catch((err: unknown) => bestEffortFailed('atomicWriteFile:rm-tmp', err))
    throw error
  }
}

export class OllamaCloudAdapter extends LlmAdapter {
  private readonly fetchImpl: typeof fetch
  private readonly cooldownPath: string
  private readonly stickyPath: string
  private cooldownWrites: Promise<void> = Promise.resolve()
  private stickyWrites: Promise<void> = Promise.resolve()
  /** key fingerprint -> cooldown deadline and the rejection that caused it. */
  private readonly cooldowns = new Map<string, { until: number; reason: string }>()
  /** key fingerprint + model -> short preference mark for model-scoped rejections. */
  private readonly modelCooldowns = new Map<string, { until: number; reason: string }>()
  private readonly sticky = new Map<string, {
    fingerprint: string
    label: string
    provider: string
    model: string
    at: number
  }>()
  private readonly routing: RoutingTraceEntry[] = []
  private readonly limiter = new AccountConcurrencyLimiter()
  private readonly breaker: CircuitBreaker
  private readonly health = new AccountHealthTracker()
  private readonly transportCache = new Map<string, { transport: TransportId; until: number }>()
  private readonly budget = new BudgetTracker()
  private readonly now: () => number
  private warnedTools = false
  private lastToolBudget: ToolBudgetSnapshot | undefined

  constructor(private readonly deps: OllamaCloudAdapterDeps) {
    super()
    this.fetchImpl = deps.fetchImpl ?? fetch
    this.cooldownPath = deps.cooldownPath ?? storagePath('cooldowns.json')
    this.stickyPath = deps.stickyPath ?? storagePath('sticky.json')
    this.now = deps.now ?? Date.now
    const initial = deps.config()
    this.breaker = new CircuitBreaker({
      enabled: initial.circuitBreakerEnabled,
      failureThreshold: initial.circuitBreakerFailureThreshold,
      failureWindowMs: initial.circuitBreakerWindowMs,
      openDurationMs: initial.circuitBreakerOpenMs,
      now: this.now,
    })
    this.loadCooldowns()
    this.loadSticky()
  }

  /** Current upstream circuit-breaker state for health/status surfaces. */
  circuitState(): CircuitSnapshot {
    return this.breaker.snapshot()
  }

  /** Last request's tool-budget telemetry for settings/status. */
  toolBudget(): ToolBudgetSnapshot | undefined {
    return this.lastToolBudget
  }

  /** Current in-memory budget usage for the given session. */
  budgetStatus(sessionId?: string): BudgetSnapshot {
    return this.budget.snapshot(
      this.deps.config().budgetGuardrails,
      sessionId === undefined ? {} : { sessionId },
    )
  }

  /** In-flight and queued request counts for one resolved key. */
  concurrencyCounters(key: string): ConcurrencyCounters {
    return this.limiter.counters(this.keyId(key))
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Ollama Cloud' }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return resolveRetryPolicy(
      {
        mode: 'normal',
        maxRetries: 5,
        retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
        backoff: { initialDelayMs: 500, maxDelayMs: 15_000, jitterRatio: 0.1 },
      },
      'llm-ollama-cloud: retryPolicy',
    )
  }

  override async listModels(
    provider: string,
    opts?: { unfiltered?: boolean },
  ): Promise<readonly LlmModelInfo[]> {
    const config = this.deps.config()
    const discovered = await refreshCatalog(config, this.fetchImpl, false, async (account) => {
      const entries = this.deps.resolveKeys !== undefined
        ? await this.deps.resolveKeys(PROVIDER)
        : [await this.deps.resolveKey(PROVIDER)]
      const normalizedBase = account.apiBase.replace(/\/+$/, '')
      const hit = entries.find((entry) => entry.kind === 'local' && (
        entry.label === account.label
        || (entry.apiBase !== undefined && entry.apiBase.replace(/\/+$/, '') === normalizedBase)
      ))
      return hit?.key
    })
    const ids = [...new Set([
      ...discovered,
      ...config.manualModels.map((model) => model.id),
      ...Object.keys(config.modelOverrides),
    ])]
    return sortForPicker(ids, config, opts?.unfiltered === true).map((id) => {
      const model = effectiveModel(id, config)
      return {
        provider,
        id,
        name: model.name === '' ? id : model.name,
        description: describeModel(model, config),
        inputModalities: model.input,
      }
    })
  }

  /** Recent routing decisions, newest first; no keys or prompt content. */
  routingTrace(): readonly RoutingTraceEntry[] {
    return [...this.routing]
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    signal?.throwIfAborted()
    const config = this.deps.config()
    const meta = effectiveModel(model, config)
    const maxTokens = effectiveMaxTokens(meta, config)
    const efforts = meta.reasoning
    const defaultEffort = meta.defaultReasoning
    return {
      provider,
      id: model,
      name: meta.name === '' ? model : meta.name,
      description: describeModel(meta, config),
      inputModalities: meta.input,
      context: { contextWindow: meta.contextWindow },
      ...(maxTokens === undefined ? {} : { defaultMaxTokens: maxTokens }),
      ...(efforts.length === 0
        ? {}
        : {
            reasoning: {
              efforts: efforts.map((effort) => ({
                id: ReasoningEffortId(effort),
                name: offLabel(effort, meta),
              })),
              ...(defaultEffort !== undefined && efforts.includes(defaultEffort)
                ? { defaultEffort: ReasoningEffortId(defaultEffort) }
                : {}),
            },
          }),
    }
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.run(options)
  }

  private async *run(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const config = this.deps.config()
    const record: RecordRequestFn = this.deps.recordRequest
      ?? ((provider, model, purpose, account, reason, outcome) =>
        defaultRecordRequest(provider, model, outcome?.at ?? Date.now(), purpose, account, reason, outcome))
    const runStartedAt = this.now()
    const sessionId = options.sessionId === undefined ? 'default' : String(options.sessionId)
    this.breaker.configure({
      enabled: config.circuitBreakerEnabled,
      failureThreshold: config.circuitBreakerFailureThreshold,
      failureWindowMs: config.circuitBreakerWindowMs,
      openDurationMs: config.circuitBreakerOpenMs,
    })
    const budgetCheck = this.budget.checkBeforeRequest(config.budgetGuardrails, {
      at: runStartedAt,
      sessionId,
    })
    for (const warning of budgetCheck.warnings) this.emitBudgetWarning(warning)
    if (!budgetCheck.allowed && budgetCheck.violation !== undefined) {
      const error = new LlmError(budgetBlockMessage(budgetCheck.violation), 'QUOTA')
      record(options.provider, options.model, options.purpose, 'default', 'default', {
        at: runStartedAt,
        ok: false,
        latencyMs: 0,
        error: 'BUDGET_LIMIT',
      })
      this.pushTrace({
        at: this.now(),
        provider: options.provider,
        model: options.model,
        account: 'default',
        reason: 'default',
        fallback: false,
        ok: false,
        error: 'BUDGET_LIMIT',
      })
      throw error
    }
    if (!this.breaker.allow()) {
      const snapshot = this.breaker.snapshot()
      const waitSec = Math.max(1, snapshot.retryAfterSec)
      const breakerError = new LlmError(
        `Ollama Cloud upstream circuit breaker is open; retry in ${waitSec}s`,
        'SERVER',
        { providerRetryAfterMs: waitSec * 1000 },
      )
      record(options.provider, options.model, options.purpose, 'default', 'default', {
        at: runStartedAt,
        ok: false,
        latencyMs: 0,
        error: 'CIRCUIT_OPEN',
      })
      this.pushTrace({
        at: this.now(),
        provider: options.provider,
        model: options.model,
        account: 'default',
        reason: 'default',
        fallback: false,
        ok: false,
        error: breakerError.code,
      })
      throw breakerError
    }
    const breakerState: BreakerRunState = { outcome: undefined }
    try {
      const baseKeys = this.deps.resolveKeys !== undefined
        ? await this.deps.resolveKeys(options.provider)
        : [await this.deps.resolveKey(options.provider)]
      let images: ImageMap | undefined
      if (hasImages(options)) {
        const store = this.deps.resolveAttachments?.()
        if (store === undefined) {
          throw new LlmError(
            'llm-ollama-cloud: image input requires the durable attachment service',
            'UNSUPPORTED_CONTENT',
          )
        }
        images = await resolveImages(options, store, options.signal)
      }
      let bodyOptions: GenerateOptions = options
      let toolBudget: ToolBudgetSnapshot = {
        toolsTotal: 0,
        toolsSent: 0,
        toolsDroppedCount: 0,
        toolsDroppedSample: [],
      }
      if (options.tools !== undefined) {
        const selection = limitToolsDetailed(options.tools, {
          priorityPatterns: config.toolPriorityPatterns,
          excludePatterns: config.toolExcludePatterns,
        })
        const limited = selection.tools ?? []
        toolBudget = {
          toolsTotal: selection.total,
          toolsSent: selection.sent,
          toolsDroppedCount: selection.droppedCount,
          toolsDroppedSample: selection.droppedSample,
        }
        if (!this.warnedTools && selection.droppedCount > 0) {
          const warning = toolCapWarning(options.tools, limited)
          if (warning !== undefined) {
            this.warnedTools = true
            this.deps.warn?.(warning)
          }
        }
        bodyOptions = { ...options, tools: limited }
      }
      this.lastToolBudget = toolBudget

      const requestedModel = options.model
      const candidates: string[] = [requestedModel]
      const seenModels = new Set<string>([requestedModel])
      const needsVision = hasImages(options)
      const needsTools = options.tools !== undefined && options.tools.length > 0
      let switches = 0
      for (const candidate of matchFallbackChain(requestedModel, config.fallbackChains)) {
        if (candidate === '' || seenModels.has(candidate)) continue
        const meta = effectiveModel(candidate, config)
        if (needsVision && !meta.input.includes('image')) continue
        if (needsTools && meta.tools === false) continue
        seenModels.add(candidate)
        candidates.push(candidate)
        switches += 1
        if (switches >= 3) break
      }

      const contextState = { retried: false }
      const transportState = { switched: false }
      let fallbackReason: string | undefined
      let lastError: LlmError | undefined
      for (let index = 0; index < candidates.length; index += 1) {
        const modelId = candidates[index]
        if (modelId === undefined) continue
        const isFallback = index > 0
        let transportOverride: TransportId | undefined
        let transportFallback = false
        for (;;) {
          const attempt = this.runModelAttempt({
            options,
            requestedModel,
            modelId,
            isFallback,
            fallbackReason,
            config,
            baseKeys,
            images,
            bodyOptions,
            record,
            breakerState,
            contextState,
            runStartedAt,
            ...(transportOverride === undefined ? {} : { transportOverride }),
            transportFallback,
            toolBudget,
          })
          let step = await attempt.next()
          while (!step.done) {
            yield step.value
            step = await attempt.next()
          }
          const outcome = step.value
          if (outcome.kind === 'success') return
          lastError = outcome.error
          if (
            !outcome.streamed
            && !transportState.switched
            && this.canAutoTransportFallback(modelId, config)
            && this.isTransportFallbackError(outcome.error)
          ) {
            const nextTransport = alternateTransport(outcome.transportUsed)
            transportState.switched = true
            transportOverride = nextTransport
            transportFallback = true
            this.deps.warn?.(
              `Ollama Cloud transport fallback: ${modelId} ${outcome.transportUsed} -> ${nextTransport} (${failureCode(outcome.error)})`,
            )
            continue
          }
          if (outcome.streamed || !outcome.eligibleFallback) throw outcome.error
          const next = candidates[index + 1]
          if (next === undefined) throw outcome.error
          fallbackReason = failureCode(outcome.error)
          this.deps.warn?.(`Ollama Cloud fallback: ${requestedModel} -> ${next} (${fallbackReason})`)
          break
        }
      }
      throw lastError ?? new LlmError('llm-ollama-cloud: no model attempt succeeded', 'TRANSPORT')
    } finally {
      if (breakerState.outcome === 'success') this.breaker.onSuccess()
      else if (breakerState.outcome === 'upstream') this.breaker.onUpstreamFailure()
      else this.breaker.onIgnored()
    }
  }

  private async *runModelAttempt(ctx: RunModelContext): AsyncGenerator<StreamChunk, ModelAttemptOutcome> {
    const {
      options,
      requestedModel,
      modelId,
      isFallback,
      fallbackReason,
      config,
      baseKeys,
      images,
      bodyOptions,
      record,
      breakerState,
      contextState,
      runStartedAt,
      transportOverride,
      transportFallback,
      toolBudget,
    } = ctx
    const model = effectiveModel(modelId, config)
    const localModelRequest = modelId.startsWith('local/')
    const localUpstreamModel = localModelRequest ? modelId.slice('local/'.length) : modelId
    const allowTransportFallback = this.canAutoTransportFallback(modelId, config)
    const resolvedTransport = transportOverride
      ?? (allowTransportFallback ? this.preferredTransport(modelId, model.transport, config) : model.transport)
    const modelForAttempt: EffectiveModel = resolvedTransport === model.transport
      ? model
      : { ...model, transport: resolvedTransport }
    const rawKeys = orderKeysForModel(baseKeys, modelId, config.modelAccountRules)
      .filter((entry) => this.keyEligibleForModel(entry, modelId, localModelRequest, localUpstreamModel))
    const matchedRule = matchModelAccount(modelId, config.modelAccountRules)
    const rule = matchedRule !== undefined && rawKeys.some((entry) => (entry.label ?? 'default') === matchedRule)
      ? matchedRule
      : undefined
    let keys = rawKeys
    let reason: RoutingReason = rule === undefined ? 'default' : 'rule'
    if (config.activeAccount !== '') {
      reason = 'pinned'
    } else if (config.stickySession && rule === undefined) {
      const previous = this.sticky.get(options.sessionId === undefined ? '' : String(options.sessionId))
      if (previous !== undefined) {
        const preferred = rawKeys.find((entry) => this.entryId(entry) === previous.fingerprint)
        if (preferred !== undefined) {
          const stickyHealthy = config.routingStrategy !== 'adaptive'
            || this.health.score(this.entryId(preferred), this.now()) >= STICKY_DEGRADE_THRESHOLD
          if (stickyHealthy) {
            keys = [preferred, ...rawKeys.filter((entry) => entry !== preferred)]
            reason = 'sticky'
          }
        }
      }
    }
    if (
      config.routingStrategy === 'adaptive'
      && rule === undefined
      && config.activeAccount === ''
      && reason !== 'sticky'
    ) {
      const now = this.now()
      const ranked = keys.map((entry, index) => ({
        entry,
        index,
        score: this.health.score(this.entryId(entry), now),
      }))
      ranked.sort((left, right) => right.score - left.score || left.index - right.index)
      keys = ranked.map((item) => item.entry)
      reason = 'adaptive'
    }
    keys = [
      ...keys.filter((entry) => !(entry.kind === 'local' && entry.fallbackOnly === true)),
      ...keys.filter((entry) => entry.kind === 'local' && entry.fallbackOnly === true),
    ]

    const availableKeys = keys.filter((entry) => !this.coolingDown(this.entryIdentity(entry)))
    const preferredKeys = availableKeys.filter((entry) => !this.modelCoolingDown(this.entryIdentity(entry), modelId))
    keys = preferredKeys.length > 0 ? preferredKeys : availableKeys

    const bodyModel = localModelRequest ? localUpstreamModel : modelId
    const modelOptions: GenerateOptions = bodyModel === options.model ? options : { ...options, model: bodyModel }
    const requestedNumCtx = modelForAttempt.transport === 'native'
      ? effectiveNumCtx(config, options.sessionId)
      : undefined
    const body = modelForAttempt.transport === 'openai-chat'
      ? buildChatBody(modelOptions, modelForAttempt, config, images)
      : buildNativeBody(modelOptions, modelForAttempt, config, images, requestedNumCtx)

    let lastError: LlmError | undefined
    if (localModelRequest && rawKeys.length === 0) {
      lastError = new LlmError(
        `local model ${modelId} has no configured local backend that advertises it`,
        'MODEL_UNSUPPORTED',
      )
    }
    let lastAccount = 'default'
    let loggedAny = false
    const tried = new Set<string>()
    for (;;) {
      const remaining = keys.filter((entry) =>
        !tried.has(this.entryId(entry)) && !this.coolingDown(this.entryIdentity(entry)))
      if (remaining.length === 0) break
      const lease = await this.limiter.acquire(remaining.map((entry) => this.entryId(entry)), {
        maxPerAccount: config.maxConcurrentPerAccount,
        queueTimeoutMs: config.queueTimeoutMs,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      const entry = remaining.find((candidate) => this.entryId(candidate) === lease.account)
      if (entry === undefined) {
        lease.release()
        continue
      }
      tried.add(lease.account)
      const attemptReason: RoutingReason = tried.size === 1 ? reason : 'rotation'
      lastAccount = entry.label ?? 'default'
      const attemptStartedAt = this.now()
      let started = false
      let responseFailure = false
      let firstChunkAt: number | undefined
      let logged = false
      let repairedToolCalls = 0
      let calibratedForAttempt: number | undefined
      const accountId = this.entryId(entry)
      const logAttempt = (ok: boolean, errorCode?: string): void => {
        if (logged) return
        logged = true
        loggedAny = true
        const ttftMs = firstChunkAt === undefined ? undefined : Math.max(0, firstChunkAt - attemptStartedAt)
        this.health.record(accountId, {
          at: attemptStartedAt,
          ok,
          ...(ok && ttftMs !== undefined ? { ttftMs } : {}),
        })
        const transportObserved = transportFallback || modelForAttempt.transport !== model.transport
        record(options.provider, modelId, options.purpose, entry.label ?? 'default', attemptReason, {
          at: attemptStartedAt,
          ok,
          latencyMs: Math.max(0, this.now() - attemptStartedAt),
          ...(ttftMs === undefined ? {} : { ttftMs }),
          ...(errorCode === undefined ? {} : { error: errorCode }),
          ...(isFallback
            ? { requestedModel, servedModel: modelId, ...(fallbackReason === undefined ? {} : { fallbackReason }) }
            : {}),
          ...(repairedToolCalls > 0 ? { repairedToolCalls } : {}),
          ...(calibratedForAttempt === undefined ? {} : { calibratedContextWindow: calibratedForAttempt }),
          ...(transportObserved
            ? {
                transportUsed: modelForAttempt.transport,
                ...(transportFallback ? { transportFallback: true } : {}),
              }
            : {}),
          ...(options.tools === undefined
            ? {}
            : {
                toolsTotal: toolBudget.toolsTotal,
                toolsSent: toolBudget.toolsSent,
                ...(toolBudget.toolsDroppedCount > 0
                  ? {
                      toolsDroppedCount: toolBudget.toolsDroppedCount,
                      toolsDroppedSample: toolBudget.toolsDroppedSample,
                    }
                  : {}),
              }),
          ...(entry.kind === 'local' ? { local: true } : {}),
        })
      }
      const onRepair = (kind: string): void => {
        repairedToolCalls += 1
        this.deps.debug?.(`Ollama Cloud repaired malformed tool-call arguments (${kind}) for ${modelId}`)
      }
      const budget = createAttemptBudget(config.maxAttemptTimeoutMs, options.signal)
      const url = this.endpointForEntry(entry, modelForAttempt.transport, config)
      try {
        let response: Response | undefined
        let responseError: LlmError | undefined
        let attemptBody = body
        for (;;) {
          response = await this.send(url, entry.key, modelForAttempt, attemptBody, config, budget.signal)
          if (response.ok) {
            responseError = undefined
            break
          }
          const text = await response.text().catch(() => '')
          const error = classifyResponseError(response.status, text, response.headers)
          responseError = error
          if (error.code === CONTEXT_WINDOW_EXCEEDED_CODE) {
            const limit = parseContextLimit(`${text} ${error.message}`)
            if (limit !== undefined) {
              await recordCalibratedContextWindow(config.apiBase, modelId, limit, this.now())
              calibratedForAttempt = limit
              if (
                !contextState.retried
                && modelForAttempt.transport === 'native'
                && requestedNumCtx !== undefined
                && requestedNumCtx > limit
              ) {
                contextState.retried = true
                attemptBody = buildNativeBody(modelOptions, modelForAttempt, config, images, limit)
                this.deps.warn?.(`Ollama Cloud context limit calibrated for ${modelId}: ${limit} tokens`)
                continue
              }
            }
          }
          break
        }
        if (response === undefined) {
          throw new LlmError('Ollama Cloud produced no response', 'TRANSPORT')
        }
        if (!response.ok) {
          const error = responseError ?? classifyResponseError(response.status, '', response.headers)
          lastError = error
          this.noteBreakerFailure(breakerState, error)
          logAttempt(false, failureCode(error))
          if (this.canAutoTransportFallback(modelId, config) && this.isTransportFallbackError(error)) {
            responseFailure = true
            break
          }
          const canRotate = keys.some((candidate) => !tried.has(this.entryId(candidate)))
          if (this.modelScoped(error)) {
            this.markModelCooldown(
              this.entryIdentity(entry),
              modelId,
              error.code === 'MODEL_UNSUPPORTED' ? 'model-unsupported' : 'model-quota',
            )
            responseFailure = true
            if (canRotate) continue
            lastError = error
            break
          }
          const retryable = this.isTransient(error) || error.code === 'INVALID_CREDENTIAL'
          const credentialOrQuota = error.code === 'INVALID_CREDENTIAL'
            || error.code === 'RATE_LIMIT'
            || error.code === 'QUOTA'
          if (retryable) {
            if (canRotate || credentialOrQuota) {
              this.markCooldown(this.entryIdentity(entry), error)
            }
            responseFailure = true
            if (canRotate) continue
            lastError = error
            break
          }
          throw error
        }

        breakerState.outcome = 'success'
        this.rememberSticky(options, entry)
        const chunks = modelForAttempt.transport === 'openai-chat'
          ? parseChatStream(response, config.idleChunkTimeoutMs, budget.signal, config.firstChunkTimeoutMs, onRepair)
          : parseNativeStream(response, config.idleChunkTimeoutMs, budget.signal, config.firstChunkTimeoutMs, onRepair)
        for await (const chunk of chunks) {
          if (firstChunkAt === undefined) firstChunkAt = this.now()
          started = true
          if (chunk.type === 'usage') {
            const sessionId = options.sessionId === undefined ? 'default' : String(options.sessionId)
            const recorded = this.budget.recordUsage(config.budgetGuardrails, {
              at: this.now(),
              sessionId,
              model: localModelRequest ? localUpstreamModel : modelId,
              inputTokens: chunk.usage.inputTokens ?? 0,
              outputTokens: chunk.usage.outputTokens ?? 0,
              cacheReadTokens: chunk.usage.cacheReadTokens ?? 0,
              local: entry.kind === 'local',
              priceOverrides: config.priceOverrides,
            })
            for (const warning of recorded.warnings) this.emitBudgetWarning(warning)
          }
          yield chunk
        }
        this.rememberWorkingTransport(modelId, modelForAttempt.transport, model.transport, config)
        this.pushTrace({
          at: this.now(),
          provider: options.provider,
          model: modelId,
          account: entry.label ?? 'default',
          reason: attemptReason,
          fallback: isFallback,
          ok: true,
        })
        logAttempt(true)
        return { kind: 'success' }
      } catch (error) {
        const classified = budget.timedOut
          ? new LlmError(
              `Ollama Cloud attempt exceeded ${config.maxAttemptTimeoutMs}ms`,
              'TIMEOUT',
              { cause: error },
            )
          : error instanceof LlmError
            ? error
            : new LlmError(
                error instanceof Error ? redactText(error.message) : 'Ollama Cloud request failed',
                'TRANSPORT',
                { cause: error },
              )
        if (options.signal?.aborted !== true && !budget.callerAborted) {
          this.noteBreakerFailure(breakerState, classified)
        }
        logAttempt(false, failureCode(classified))
        if (started || options.signal?.aborted === true) throw budget.timedOut ? classified : error
        lastError = classified
        const canRotate = keys.some((candidate) => !tried.has(this.entryId(candidate)))
          && (this.isTransient(classified) || this.modelScoped(classified))
        const credentialOrQuota = classified.code === 'INVALID_CREDENTIAL'
          || classified.code === 'RATE_LIMIT'
          || classified.code === 'QUOTA'
        if (this.modelScoped(classified)) {
          this.markModelCooldown(
            this.entryIdentity(entry),
            modelId,
            classified.code === 'MODEL_UNSUPPORTED' ? 'model-unsupported' : 'model-quota',
          )
          if (!canRotate) break
          continue
        }
        if (!responseFailure && (canRotate || credentialOrQuota)) {
          this.markCooldown(this.entryIdentity(entry), classified)
        }
        if (!canRotate) break
      } finally {
        lease.release()
        budget.dispose()
      }
    }

    const cooldownEntries = rawKeys
      .map((entry) => this.cooldowns.get(this.entryId(entry)))
      .filter((entry): entry is { until: number; reason: string } => entry !== undefined && entry.until > Date.now())

    let finalError = lastError
    if (finalError === undefined) {
      if (cooldownEntries.length > 0) {
        const minUntil = Math.min(...cooldownEntries.map((e) => e.until))
        const remainingMinutes = Math.max(1, Math.ceil((minUntil - Date.now()) / 60_000))
        const reasons = new Set(cooldownEntries.map((e) => e.reason))
        if (reasons.has('invalid-credential') && reasons.size === 1) {
          finalError = new LlmError(
            `llm-ollama-cloud: every configured account is cooling down due to invalid credentials (retry in ${remainingMinutes}m)`,
            'INVALID_CREDENTIAL',
          )
        } else if (reasons.has('quota') && !reasons.has('rate-limit')) {
          finalError = new LlmError(
            `llm-ollama-cloud: every configured account is cooling down due to quota limits (retry in ${remainingMinutes}m)`,
            'QUOTA',
          )
        } else {
          finalError = new LlmError(
            `llm-ollama-cloud: every configured account is cooling down after provider rejections (retry in ${remainingMinutes}m)`,
            'RATE_LIMIT',
          )
        }
      } else {
        finalError = new LlmError(
          'llm-ollama-cloud: every configured account is cooling down after provider rejections',
          'RATE_LIMIT',
        )
      }
    }
    if (!loggedAny) {
      const transportObserved = transportFallback || modelForAttempt.transport !== model.transport
      record(options.provider, modelId, options.purpose, lastAccount, reason, {
        at: runStartedAt,
        ok: false,
        latencyMs: 0,
        error: finalError.code,
        ...(isFallback
          ? { requestedModel, servedModel: modelId, ...(fallbackReason === undefined ? {} : { fallbackReason }) }
          : {}),
        ...(transportObserved
          ? {
              transportUsed: modelForAttempt.transport,
              ...(transportFallback ? { transportFallback: true } : {}),
            }
          : {}),
      })
    }
    this.pushTrace({
      at: this.now(),
      provider: options.provider,
      model: modelId,
      account: lastAccount,
      reason,
      fallback: isFallback,
      ok: false,
      error: finalError.code,
    })
    return {
      kind: 'failed',
      error: finalError,
      streamed: false,
      eligibleFallback: FALLBACK_ELIGIBLE_CODES.has(finalError.code),
      lastAccount,
      transportUsed: modelForAttempt.transport,
    }
  }

  private canAutoTransportFallback(modelId: string, config: ResolvedConfig): boolean {
    return config.autoTransportFallback && config.modelTransports[modelId] === undefined
  }

  private preferredTransport(modelId: string, primary: TransportId, config: ResolvedConfig): TransportId {
    if (!this.canAutoTransportFallback(modelId, config)) return primary
    const entry = this.transportCache.get(modelId)
    if (entry === undefined) return primary
    if (entry.until <= this.now()) {
      this.transportCache.delete(modelId)
      return primary
    }
    return entry.transport
  }

  private rememberWorkingTransport(
    modelId: string,
    used: TransportId,
    primary: TransportId,
    config: ResolvedConfig,
  ): void {
    if (!this.canAutoTransportFallback(modelId, config)) return
    if (used === primary) {
      this.transportCache.delete(modelId)
      return
    }
    const now = this.now()
    for (const [id, entry] of this.transportCache) {
      if (entry.until <= now) this.transportCache.delete(id)
    }
    if (!this.transportCache.has(modelId) && this.transportCache.size >= 200) {
      const oldest = this.transportCache.keys().next().value
      if (oldest !== undefined) this.transportCache.delete(oldest)
    }
    this.transportCache.set(modelId, { transport: used, until: now + TRANSPORT_FALLBACK_TTL_MS })
  }

  private isTransportFallbackError(error: LlmError): boolean {
    const status = error.failure?.status
    if (status !== undefined && TRANSPORT_FALLBACK_STATUSES.has(status)) return true
    return error.code === 'MALFORMED_RESPONSE'
  }

  private rememberSticky(options: GenerateOptions, entry: ResolvedKey): void {
    if (!this.deps.config().stickySession) return
    if (options.sessionId === undefined) return
    const sessionId = String(options.sessionId)
    if (!this.sticky.has(sessionId) && this.sticky.size >= 500) {
      const oldest = this.sticky.keys().next().value
      if (oldest !== undefined) this.sticky.delete(oldest)
    }
    this.sticky.set(sessionId, {
      fingerprint: this.entryId(entry),
      label: entry.label ?? 'default',
      provider: options.provider,
      model: options.model,
      at: Date.now(),
    })
    this.persistSticky()
  }

  /** Await pending sticky persistence writes (tests and shutdown). */
  async flushSticky(): Promise<void> {
    await this.stickyWrites
  }

  private loadSticky(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.stickyPath, 'utf8')) as { sticky?: unknown }
      const entries = parsed.sticky
      if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) return
      for (const [sessionId, value] of Object.entries(entries as Record<string, unknown>)) {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
        const record = value as Record<string, unknown>
        const fingerprint = record.fingerprint
        const label = record.label
        const provider = record.provider
        const model = record.model
        const at = record.at
        if (typeof fingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(fingerprint)) continue
        if (typeof label !== 'string' || label === '') continue
        if (typeof provider !== 'string' || provider === '') continue
        if (typeof model !== 'string' || model === '') continue
        if (typeof at !== 'number' || !Number.isFinite(at)) continue
        this.sticky.set(sessionId, { fingerprint, label, provider, model, at })
      }
      this.pruneSticky()
    } catch (error) {
      // Missing or corrupt state is ignored; sticky routing is an optimization.
      bestEffortFailed('sticky state is unavailable', error)
    }
  }

  private pruneSticky(): void {
    const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000
    for (const [sessionId, entry] of this.sticky) {
      if (entry.at < cutoff) this.sticky.delete(sessionId)
    }
    const overflow = this.sticky.size - 500
    if (overflow <= 0) return
    const oldest = [...this.sticky.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, overflow)
    for (const [sessionId] of oldest) this.sticky.delete(sessionId)
  }

  private persistSticky(): void {
    this.pruneSticky()
    const payload = JSON.stringify({ sticky: Object.fromEntries(this.sticky) })
    this.stickyWrites = this.stickyWrites
      .then(async () => {
        await atomicWriteFile(this.stickyPath, payload)
      })
      .catch((err: unknown) => bestEffortFailed('persistSticky', err))
  }

  private pushTrace(entry: RoutingTraceEntry): void {
    this.routing.unshift(entry)
    if (this.routing.length > 20) this.routing.length = 20
  }

  private async send(
    url: string,
    key: string,
    model: EffectiveModel,
    body: Record<string, unknown>,
    config: ResolvedConfig,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      ...attributionHeaders(),
      ...(key === '' ? {} : { authorization: `Bearer ${key}` }),
      'content-type': 'application/json',
      accept: model.transport === 'openai-chat' ? 'text/event-stream' : 'application/x-ndjson',
      'user-agent': config.userAgent,
    }
    const policy = retryPolicy(config)
    const wait = async (delayMs: number): Promise<void> => {
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          let settled = false
          let timer: ReturnType<typeof setTimeout> | undefined
          const finish = (): void => {
            if (settled) return
            settled = true
            if (timer !== undefined) clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            resolve()
          }
          const onAbort = (): void => finish()
          timer = setTimeout(finish, delayMs)
          signal?.addEventListener('abort', onAbort, { once: true })
          if (signal?.aborted === true) finish()
        })
      }
      signal?.throwIfAborted()
    }
    const retryWait = (attempt: number, headers?: Headers): number => {
      const fromHeader = headers === undefined
        ? undefined
        : retryAfterDelay(headers.get('retry-after'), { capMs: RETRY_AFTER_CAP_MS, jitter: 0.15 })
      return fromHeader ?? retryDelay(attempt, policy)
    }

    for (let attempt = 0; ; attempt += 1) {
      const controller = new AbortController()
      let timedOut = false
      const onAbort = (): void => controller.abort(signal?.reason)
      signal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, config.requestTimeoutMs)
      timer.unref?.()

      try {
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'error',
          signal: controller.signal,
        })
        if (attempt < policy.maxRetries && isRetryableStatus(response.status)) {
          const delayMs = retryWait(attempt, response.headers)
          await response.body?.cancel()
          await wait(delayMs)
          continue
        }
        return response
      } catch (error) {
        if (signal?.aborted === true) throw signal.reason ?? error
        if (timedOut) {
          const timeout = new LlmError(
            `Ollama Cloud did not return response headers within ${config.requestTimeoutMs}ms`,
            'TIMEOUT',
            { cause: error },
          )
          if (attempt < policy.maxRetries) {
            await wait(retryWait(attempt))
            continue
          }
          throw timeout
        }
        if (attempt < policy.maxRetries) {
          await wait(retryWait(attempt))
          continue
        }
        throw error
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
    }
  }

  private keyId(key: string): string {
    return createHash('sha256').update(key).digest('hex').slice(0, 16)
  }

  private entryIdentity(entry: ResolvedKey): string {
    return entry.identity ?? entry.key
  }

  private entryId(entry: ResolvedKey): string {
    return this.keyId(this.entryIdentity(entry))
  }

  private emitBudgetWarning(message: string): void {
    this.deps.warn?.(message)
    this.deps.notify?.(message, 'warn')
  }

  private endpointForEntry(entry: ResolvedKey, transport: TransportId, config: ResolvedConfig): string {
    if (entry.kind === 'local' && typeof entry.apiBase === 'string' && entry.apiBase !== '') {
      const base = entry.apiBase.replace(/\/+$/, '')
      if (transport === 'openai-chat') {
        return base.endsWith('/v1')
          ? `${base}/chat/completions`
          : `${base}/v1/chat/completions`
      }
      return `${base}/api/chat`
    }
    return endpointFor(transport, config)
  }

  private keyEligibleForModel(
    entry: ResolvedKey,
    modelId: string,
    localModelRequest: boolean,
    localUpstreamModel: string,
  ): boolean {
    const isLocal = entry.kind === 'local'
    if (localModelRequest) {
      if (!isLocal) return false
      const known = entry.apiBase === undefined ? undefined : localModelsFor(entry.apiBase)
      return known === undefined || known.includes(localUpstreamModel)
    }
    if (isLocal) {
      const known = entry.apiBase === undefined ? undefined : localModelsFor(entry.apiBase)
      if (known !== undefined && !known.includes(modelId)) return false
    }
    return true
  }

  private coolingDown(key: string): boolean {
    const id = this.keyId(key)
    const entry = this.cooldowns.get(id)
    if (entry === undefined) return false
    if (entry.until <= Date.now()) {
      this.cooldowns.delete(id)
      return false
    }
    return true
  }

  private modelKey(key: string, model: string): string {
    return `${this.keyId(key)}:${model}`
  }

  private modelCoolingDown(key: string, model: string): boolean {
    const id = this.modelKey(key, model)
    const entry = this.modelCooldowns.get(id)
    if (entry === undefined) return false
    if (entry.until <= Date.now()) {
      this.modelCooldowns.delete(id)
      return false
    }
    return true
  }

  private markModelCooldown(key: string, model: string, reason: string): void {
    const now = Date.now()
    for (const [id, entry] of this.modelCooldowns) {
      if (entry.until <= now) this.modelCooldowns.delete(id)
    }
    this.modelCooldowns.set(this.modelKey(key, model), { until: now + 5 * 60_000, reason })
    const overflow = this.modelCooldowns.size - 200
    if (overflow <= 0) return
    const oldest = [...this.modelCooldowns.entries()].sort((a, b) => a[1].until - b[1].until).slice(0, overflow)
    for (const [id] of oldest) this.modelCooldowns.delete(id)
  }

  /**
   * A model-scoped rejection says nothing about the key's other models:
   * `:free` models and other paid models may still work on the same account.
   * Only account-wide quota, credential and rate-limit responses cool the key.
   */
  private modelScoped(error: LlmError): boolean {
    if (error.code === 'MODEL_UNSUPPORTED') return true
    if (error.code !== 'QUOTA') return false
    const detail = error.message.toLowerCase()
    return detail.includes('model')
      && (detail.includes('credit')
        || detail.includes('quota')
        || detail.includes('allowance')
        || detail.includes('limit'))
  }

  /** Current cooldown for one resolved key, if any. */
  accountHealth(key: string): { coolingUntil: number; reason: string } | undefined {
    const id = this.keyId(key)
    const entry = this.cooldowns.get(id)
    if (entry === undefined) return undefined
    if (entry.until <= Date.now()) {
      this.cooldowns.delete(id)
      return undefined
    }
    return { coolingUntil: entry.until, reason: entry.reason }
  }

  /** Await pending cooldown persistence writes (tests and shutdown). */
  async flushCooldowns(): Promise<void> {
    await this.cooldownWrites
  }

  /** Manually clear active account/model cooldowns and reset the breaker. */
  clearCooldowns(): void {
    this.cooldowns.clear()
    this.modelCooldowns.clear()
    this.breaker.reset()
    this.persistCooldowns()
  }

  /** Clear cooldowns for one resolved key only; other accounts keep their state. */
  clearAccountCooldowns(key: string): boolean {
    const id = this.keyId(key)
    let removed = this.cooldowns.delete(id)
    const prefix = `${id}:`
    for (const modelKey of [...this.modelCooldowns.keys()]) {
      if (modelKey.startsWith(prefix)) {
        this.modelCooldowns.delete(modelKey)
        removed = true
      }
    }
    this.persistCooldowns()
    return removed
  }

  modelCooldownCount(key: string): number {
    const prefix = `${this.keyId(key)}:`
    const now = Date.now()
    let count = 0
    for (const [id, entry] of this.modelCooldowns) {
      if (!id.startsWith(prefix)) continue
      if (entry.until <= now) {
        this.modelCooldowns.delete(id)
        continue
      }
      count += 1
    }
    return count
  }

  /** Adaptive health snapshot for one resolved key. */
  healthFor(key: string): AccountHealthSnapshot {
    return this.health.snapshot(this.keyId(key), this.now())
  }

  /** Active cooldown reasons and remaining times for diagnostics; no keys or labels. */
  cooldownSummary(now = this.now()): Array<{ reason: string; remainingMs: number }> {
    const out: Array<{ reason: string; remainingMs: number }> = []
    for (const [id, entry] of this.cooldowns) {
      if (entry.until <= now) {
        this.cooldowns.delete(id)
        continue
      }
      out.push({ reason: entry.reason, remainingMs: Math.max(0, entry.until - now) })
    }
    for (const [id, entry] of this.modelCooldowns) {
      if (entry.until <= now) {
        this.modelCooldowns.delete(id)
        continue
      }
      out.push({ reason: entry.reason, remainingMs: Math.max(0, entry.until - now) })
    }
    return out.sort((left, right) => right.remainingMs - left.remainingMs)
  }

  /** Minimal live request for one model with sanitized diagnostics. */
  async pingModel(opts: ModelPingOptions): Promise<ModelPingResult> {
    const config = this.deps.config()
    const startedAt = this.now()
    const baseModel = effectiveModel(opts.modelId, config)
    const transport = opts.transport ?? this.preferredTransport(opts.modelId, baseModel.transport, config)
    const model: EffectiveModel = transport === baseModel.transport ? baseModel : { ...baseModel, transport }
    const budget = createAttemptBudget(this.deps.pingTimeoutMs ?? 15_000)
    const record: RecordRequestFn = this.deps.recordRequest
      ?? ((provider, modelId, purpose, account, reason, outcome) =>
        defaultRecordRequest(provider, modelId, outcome?.at ?? Date.now(), purpose, account, reason, outcome))
    let httpStatus = 0
    let ttftMs: number | null = null
    let accountLabel = 'default'
    const finish = (ok: boolean, errorSummary?: string, errorCode?: string): ModelPingResult => {
      const totalMs = Math.max(0, this.now() - startedAt)
      const summary = errorSummary === undefined ? undefined : sanitizeDiagnosticsText(errorSummary, 300)
      record(PROVIDER, opts.modelId, 'ping', accountLabel, 'default', {
        at: startedAt,
        ok,
        latencyMs: totalMs,
        ...(ttftMs === null ? {} : { ttftMs }),
        ...(errorCode === undefined ? {} : { error: errorCode }),
        transportUsed: transport,
        isProbe: true,
      })
      return {
        ok,
        modelId: opts.modelId,
        accountLabel: sanitizeDiagnosticsText(accountLabel, 200),
        transport,
        ttftMs,
        totalMs,
        httpStatus,
        ...(summary === undefined ? {} : { errorSummary: summary }),
      }
    }
    try {
      const budgetCheck = this.budget.checkBeforeRequest(config.budgetGuardrails, {
        at: startedAt,
        sessionId: 'ping',
      })
      for (const warning of budgetCheck.warnings) this.emitBudgetWarning(warning)
      if (!budgetCheck.allowed && budgetCheck.violation !== undefined) {
        return finish(false, budgetBlockMessage(budgetCheck.violation), 'BUDGET_LIMIT')
      }
      let resolved: readonly ResolvedKey[]
      try {
        resolved = this.deps.resolveKeys !== undefined
          ? await this.deps.resolveKeys(PROVIDER)
          : [await this.deps.resolveKey(PROVIDER)]
      } catch (error) {
        return finish(
          false,
          error instanceof Error ? error.message : 'credential unavailable',
          'CREDENTIAL_ERROR',
        )
      }
      const localRequest = opts.modelId.startsWith('local/')
      const localRaw = localRequest ? opts.modelId.slice('local/'.length) : opts.modelId
      const eligibleKeys = orderKeysForModel(resolved, opts.modelId, config.modelAccountRules)
        .filter((candidate) => this.keyEligibleForModel(candidate, opts.modelId, localRequest, localRaw))
      const ordered = [
        ...eligibleKeys.filter((candidate) => !(candidate.kind === 'local' && candidate.fallbackOnly === true)),
        ...eligibleKeys.filter((candidate) => candidate.kind === 'local' && candidate.fallbackOnly === true),
      ]
      const wanted = opts.accountId?.trim()
      let entry: ResolvedKey | undefined
      if (wanted !== undefined && wanted !== '') {
        entry = ordered.find((candidate) => (candidate.label ?? 'default') === wanted)
        accountLabel = wanted
        if (entry === undefined) return finish(false, 'unknown account', 'UNKNOWN_ACCOUNT')
      } else {
        const pinned = config.activeAccount.trim()
        if (pinned !== '') {
          entry = ordered.find((candidate) => (candidate.label ?? 'default') === pinned)
        }
        if (entry === undefined) {
          const available = ordered.filter((candidate) => !this.coolingDown(this.entryIdentity(candidate)))
          entry = (available.length > 0 ? available : ordered)[0]
        }
        if (entry === undefined) {
          return finish(
            false,
            localRequest
              ? `local model ${opts.modelId} has no configured local backend that advertises it`
              : 'no credential configured',
            localRequest ? 'MODEL_UNSUPPORTED' : 'NO_CREDENTIAL',
          )
        }
        accountLabel = entry.label ?? 'default'
      }
      const modelOptions: GenerateOptions = {
        provider: PROVIDER,
        model: localRequest ? localRaw : opts.modelId,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK' }] }],
        reasoningEffort: ReasoningEffortId('off'),
        maxTokens: 16,
        signal: budget.signal,
      }
      const requestedNumCtx = transport === 'native' ? effectiveNumCtx(config, undefined) : undefined
      const body = transport === 'openai-chat'
        ? buildChatBody(modelOptions, model, config, undefined)
        : buildNativeBody(modelOptions, model, config, undefined, requestedNumCtx)
      const response = await this.send(this.endpointForEntry(entry, transport, config), entry.key, model, body, config, budget.signal)
      httpStatus = response.status
      if (!response.ok) {
        let text = ''
        try {
          text = await response.text()
        } catch (error) {
          bestEffortFailed('ping response text failed', error)
        }
        const classified = classifyResponseError(response.status, text, response.headers)
        return finish(false, classified.message, failureCode(classified))
      }
      const chunks = transport === 'openai-chat'
        ? parseChatStream(response, config.idleChunkTimeoutMs, budget.signal, config.firstChunkTimeoutMs)
        : parseNativeStream(response, config.idleChunkTimeoutMs, budget.signal, config.firstChunkTimeoutMs)
      for await (const chunk of chunks) {
        if (ttftMs === null) ttftMs = Math.max(0, this.now() - startedAt)
        if (chunk.type === 'usage') {
          const recorded = this.budget.recordUsage(config.budgetGuardrails, {
            at: this.now(),
            sessionId: 'ping',
            model: localRequest ? localRaw : opts.modelId,
            inputTokens: chunk.usage.inputTokens ?? 0,
            outputTokens: chunk.usage.outputTokens ?? 0,
            cacheReadTokens: chunk.usage.cacheReadTokens ?? 0,
            local: entry.kind === 'local',
            priceOverrides: config.priceOverrides,
          })
          for (const warning of recorded.warnings) this.emitBudgetWarning(warning)
        }
      }
      return finish(true)
    } catch (error) {
      const classified = budget.timedOut
        ? new LlmError('Ollama Cloud ping timed out', 'TIMEOUT', { cause: error })
        : error instanceof LlmError
          ? error
          : new LlmError(
              error instanceof Error ? redactText(error.message) : 'Ollama Cloud ping failed',
              'TRANSPORT',
              { cause: error },
            )
      if (classified.failure?.status !== undefined) httpStatus = classified.failure.status
      return finish(false, classified.message, failureCode(classified))
    } finally {
      budget.dispose()
    }
  }

  /** Lightweight diagnostic probe for all accounts (or one) with no key leakage. */
  async probeAccounts(accountId?: string): Promise<AccountProbeRow[]> {
    const config = this.deps.config()
    const resolved = this.deps.resolveKeys !== undefined
      ? await this.deps.resolveKeys(PROVIDER)
      : [await this.deps.resolveKey(PROVIDER)]
    const inputs = resolved
      .filter((entry) => entry.kind !== 'local')
      .map((entry) => {
        const label = entry.label ?? 'default'
        const identity = this.entryIdentity(entry)
        const health = this.accountHealth(identity)
        return {
          accountId: label,
          key: entry.key,
          cooldownUntil: health?.coolingUntil ?? 0,
          cooldownReason: health?.reason ?? '',
          modelScopedCooldownsCount: this.modelCooldownCount(identity),
        }
      })
      .filter((entry) => accountId === undefined || entry.accountId === accountId)
    return probeAccountKeys(inputs, {
      url: config.usageUrl,
      fetchImpl: this.fetchImpl,
      userAgent: config.userAgent,
      timeoutMs: this.deps.probeTimeoutMs ?? 8_000,
      concurrency: 3,
      now: this.now,
    })
  }

  private loadCooldowns(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.cooldownPath, 'utf8')) as { cooldowns?: unknown }
      const entries = parsed.cooldowns
      if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) return
      for (const [id, value] of Object.entries(entries as Record<string, unknown>)) {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
        const until = (value as { until?: unknown }).until
        const reason = (value as { reason?: unknown }).reason
        if (typeof until !== 'number' || !Number.isFinite(until) || until <= Date.now()) continue
        if (typeof reason !== 'string' || reason === '') continue
        this.cooldowns.set(id, { until, reason })
      }
      this.pruneCooldowns()
    } catch (error) {
      // Missing or corrupt state is ignored; cooldowns are an optimization.
      bestEffortFailed('cooldown state is unavailable', error)
    }
  }

  private pruneCooldowns(): void {
    const now = Date.now()
    for (const [id, entry] of this.cooldowns) {
      if (entry.until <= now) this.cooldowns.delete(id)
    }
    const overflow = this.cooldowns.size - 50
    if (overflow <= 0) return
    const oldest = [...this.cooldowns.entries()].sort((a, b) => a[1].until - b[1].until).slice(0, overflow)
    for (const [id] of oldest) this.cooldowns.delete(id)
  }

  private persistCooldowns(): void {
    this.pruneCooldowns()
    const payload = JSON.stringify({ cooldowns: Object.fromEntries(this.cooldowns) })
    this.cooldownWrites = this.cooldownWrites
      .then(async () => {
        await atomicWriteFile(this.cooldownPath, payload)
      })
      .catch((err: unknown) => bestEffortFailed('persistCooldowns', err))
  }

  private markCooldown(key: string, error: LlmError): void {
    const status = error.failure?.status ?? 0
    const providerDelay = error.failure?.providerRetryAfterMs
    const delayed = providerDelay !== undefined && providerDelay > 0
      ? applyRetryAfterJitter(providerDelay, 0.15)
      : undefined
    let delayMs = 30_000
    let reason = 'transport'
    if (error.code === 'QUOTA' || status === 402) {
      delayMs = delayed ?? 10 * 60 * 1000
      reason = 'quota'
    } else if (error.code === 'INVALID_CREDENTIAL' || status === 401 || status === 403) {
      // 5 minutes (not 24h) so transient proxy, credential refresh, or local Ollama errors
      // do not permanently disable the provider for an entire day.
      delayMs = 5 * 60 * 1000
      reason = 'invalid-credential'
    } else if (error.code === 'RATE_LIMIT' || status === 429) {
      delayMs = delayed ?? 60_000
      reason = 'rate-limit'
    }
    this.cooldowns.set(this.keyId(key), { until: Date.now() + delayMs, reason })
    this.persistCooldowns()
  }

  private isUpstreamFailure(error: LlmError): boolean {
    const status = error.failure?.status
    if (status === 502 || status === 503 || status === 504) return true
    return error.code === 'TRANSPORT' || error.code === 'TIMEOUT'
  }

  private noteBreakerFailure(state: BreakerRunState, error: LlmError): void {
    if (this.isUpstreamFailure(error)) state.outcome = 'upstream'
    else if (state.outcome === undefined) state.outcome = 'ignored'
  }

  private isTransient(error: LlmError): boolean {
    return error.code === 'RATE_LIMIT'
      || error.code === 'QUOTA'
      || error.code === 'SERVER'
      || error.code === 'TIMEOUT'
      || error.code === 'TRANSPORT'
      || error.code === 'EMPTY_RESPONSE'
  }
}

function offLabel(id: string, meta: EffectiveModel): string {
  if (id === 'off' || id === 'none') return 'Off'
  if (id === 'high' && meta.reasoningToggle) return 'On'
  return effortName(id)
}
