import { createRequire } from 'node:module'

import z from '@deepseek-ai/schemastery'

import { checkEndpoint, endpointOr } from './endpoints.ts'

export const NS = 'llm-ollama-cloud'
export const DEFAULT_API_KEY_ENV = 'OLLAMA_API_KEY'
export const DEFAULT_API_BASE = 'https://ollama.com'
export const DEFAULT_OPENAI_BASE = 'https://ollama.com/v1'
export const DEFAULT_USAGE_URL = 'https://ollama.com/api/usage'
export const DEFAULT_BALANCE_URL = 'https://ollama.com/api/balance'
const packageJson = createRequire(import.meta.url)('../package.json') as { version?: unknown }
export const PLUGIN_VERSION = typeof packageJson.version === 'string' && packageJson.version !== '' ? packageJson.version : '0.0.0'
export const DEFAULT_USER_AGENT = `dsh-ollama-cloud-provider/${PLUGIN_VERSION}`
export const DEFAULT_CONTEXT_WINDOW = 131_072
export const DEFAULT_MAX_TOKENS = 32_768
export const DEFAULT_GENERATE_MAX_TOKENS = 131_072

export type TransportId = 'native' | 'openai-chat'

export type AccountKind = 'cloud' | 'local'

export interface AccountConfig {
  label?: string
  apiKeyEnv?: string
  apiKey?: string
  kind?: AccountKind
  apiBase?: string
  fallbackOnly?: boolean
}

export interface BudgetGuardrailsConfig {
  warnQuotaPercent?: number
  dailyTokenLimit?: number | null
  dailySpendUsdLimit?: number | null
  sessionTokenLimit?: number | null
  hardLimitAction?: 'warn' | 'block'
}

export interface ResolvedBudgetGuardrails {
  warnQuotaPercent: number
  dailyTokenLimit?: number
  dailySpendUsdLimit?: number
  sessionTokenLimit?: number
  hardLimitAction: 'warn' | 'block'
}

export interface ModelAccountRule {
  pattern: string
  account: string
}

export type RoutingStrategy = 'ordered' | 'adaptive'

export interface FallbackChain {
  pattern: string
  fallbacks: string[]
  enabled?: boolean
}

export interface ModelPriceOverride {
  input?: number
  output?: number
  cacheRead?: number
}

/**
 * Plugin configuration. Every field except the literal `apiKey` is volatile:
 * the harness projects settings forms from schema fields carrying that marker.
 */
export interface ModelOverride {
  contextWindow?: number
  image?: boolean
  thinking?: boolean
  reasoningEfforts?: string[]
  defaultEffort?: string
  enabled?: boolean
}

export interface ManualModel {
  id: string
  enabled?: boolean
  name?: string
  contextWindow?: number
  maxTokens?: number
  image?: boolean
  thinking?: boolean
  reasoningEfforts?: string[]
  defaultReasoning?: string
  tools?: boolean
}

export interface Config {
  /** Credential reference resolved per request; defaults to `OLLAMA_API_KEY`. */
  apiKeyEnv?: string
  /** Literal key for composition config only; stripped from settings reads. */
  apiKey?: string
  /** Native API root; defaults to `https://ollama.com`. */
  apiBase?: string
  /** OpenAI-compatible root; defaults to `https://ollama.com/v1`. */
  openAiBase?: string
  /** Cloud usage endpoint. */
  usageUrl?: string
  /** Cloud balance endpoint. */
  balanceUrl?: string
  /** Default wire protocol for chat. */
  transport?: TransportId
  /** Per-model transport overrides; wins over `transport`. */
  modelTransports?: Record<string, TransportId>
  /** Milliseconds to wait for response headers; defaults to 300s. */
  requestTimeoutMs?: number
  /** Milliseconds a stream may stall; defaults to 300s. */
  streamIdleTimeoutMs?: number
  /** Wait for the first stream chunk; falls back to attemptTimeoutMs/streamIdleTimeoutMs. */
  firstChunkTimeoutMs?: number
  /** Max pause between stream chunks; falls back to streamIdleTimeoutMs. */
  idleChunkTimeoutMs?: number
  /** Whole-attempt budget; 0 disables the independent budget. */
  attemptTimeoutMs?: number
  /** Whole-attempt budget cap; falls back to attemptTimeoutMs. */
  maxAttemptTimeoutMs?: number
  /** In-flight requests allowed per account; 0 disables the limiter. */
  maxConcurrentPerAccount?: number
  /** How long a request may wait for a free account slot; defaults to 15s. */
  queueTimeoutMs?: number
  /** Enable the upstream circuit breaker. */
  circuitBreakerEnabled?: boolean
  /** Pre-response fallback to the other transport on protocol/server errors. */
  autoTransportFallback?: boolean
  /** Consecutive upstream failures before the breaker opens. */
  circuitBreakerFailureThreshold?: number
  /** Window in milliseconds for counting consecutive failures. */
  circuitBreakerWindowMs?: number
  /** Initial open duration in milliseconds before a half-open probe. */
  circuitBreakerOpenMs?: number
  /** Pre-response retry count; 0 disables internal retries. */
  retryMaxRetries?: number
  retryBaseDelayMs?: number
  retryMaxDelayMs?: number
  /** Jitter fraction, 0..1. */
  retryJitter?: number
  /** Visible-model allowlist; empty with `showAllModels:false` means none. */
  visibleModels?: string[]
  /** Explicit all-models switch; absent means derive from `visibleModels`. */
  showAllModels?: boolean
  /** Per-model visibility overrides; wins over `visibleModels`. */
  modelVisibility?: Record<string, boolean>
  /** Manual catalog entries and overrides; merged over live discovery. */
  manualModels?: ManualModel[]
  /** Per-model capability/thinking overrides; wins over manual entries. */
  modelOverrides?: Record<string, ModelOverride>
  /** Stable picker order; ids not listed follow by name. */
  modelOrder?: string[]
  /** Hide models the cloud marks unsupported in the API; defaults to true. */
  filterModelsByPlan?: boolean
  /** Global context-window override. */
  contextWindow?: number
  /** Per-model context-window overrides. */
  contextWindowOverrides?: Record<string, number>
  /** Per-turn output cap; `0` omits `num_predict`/`max_tokens`. */
  maxOutputTokens?: number
  /** Optional Ollama native generation defaults. */
  temperature?: number
  topK?: number
  topP?: number
  minP?: number
  seed?: number
  repeatPenalty?: number
  repeatLastN?: number
  numCtx?: number
  keepAlive?: string
  stop?: string[]
  /** Refresh the model catalog at mount and on an interval. */
  autoRefresh?: boolean
  /** Catalog refresh interval in minutes; 0 = mount only. */
  refreshMinutes?: number
  /** Extra accounts for rotation. */
  accounts?: AccountConfig[]
  /** Preferred account per model glob; others remain fallbacks. */
  modelAccountRules?: ModelAccountRule[]
  /** Prefer the last successful account for a conversation. */
  stickySession?: boolean
  /** Account selection strategy; defaults to the configured order. */
  routingStrategy?: RoutingStrategy
  /** Ordered fallback models when every account for the primary model is exhausted. */
  fallbackChains?: FallbackChain[]
  /** Pinned account label; empty means automatic. */
  activeAccount?: string
  /** Show the quota card in the sidebar. */
  showSidebarQuota?: boolean
  /** Optional plan label shown on the sidebar card, for example PRO. */
  planLabel?: string
  /** Per-model price overrides in USD per 1M tokens. */
  priceOverrides?: Record<string, ModelPriceOverride>
  /** Product user agent sent to Ollama Cloud. */
  userAgent?: string
  /** Models pinned first in the picker, in this order. */
  pinnedModels?: string[]
  /** Models hidden from the picker; direct id resolution stays available. */
  hiddenModels?: string[]
  /** Tool glob patterns promoted ahead of other non-core tools. */
  toolPriorityPatterns?: string[]
  /** Tool glob patterns excluded before the 128-tool cap. */
  toolExcludePatterns?: string[]
  /** Soft and hard budget thresholds with deduplicated warnings. */
  budgetGuardrails?: BudgetGuardrailsConfig
  /** Web search/fetch cache TTL in seconds; 0 disables caching. */
  webCacheTtlSec?: number
}

function markVolatile<T>(schema: T): T {
  const mark = (schema as { volatile?: () => T }).volatile
  return typeof mark === 'function' ? mark.call(schema) : schema
}

export const Config: z<Config> = z.object({
  apiKeyEnv: markVolatile(z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV)),
  apiKey: z.string().role('secret'),
  apiBase: markVolatile(z.string().default(DEFAULT_API_BASE)),
  openAiBase: markVolatile(z.string().default(DEFAULT_OPENAI_BASE)),
  usageUrl: markVolatile(z.string().default(DEFAULT_USAGE_URL)),
  balanceUrl: markVolatile(z.string().default(DEFAULT_BALANCE_URL)),
  transport: markVolatile(z.union(['native', 'openai-chat']).default('native')),
  modelTransports: markVolatile(z.dict(z.union(['native', 'openai-chat'])).default({})),
  requestTimeoutMs: markVolatile(z.number().min(1).max(2_147_483_647).default(300_000)),
  streamIdleTimeoutMs: markVolatile(z.number().min(1).max(2_147_483_647).default(300_000)),
  firstChunkTimeoutMs: markVolatile(z.number().min(1).max(2_147_483_647)),
  idleChunkTimeoutMs: markVolatile(z.number().min(1).max(2_147_483_647)),
  attemptTimeoutMs: markVolatile(z.number().min(0).max(3_600_000).step(1).default(0)),
  maxAttemptTimeoutMs: markVolatile(z.number().min(0).max(3_600_000).step(1)),
  maxConcurrentPerAccount: markVolatile(z.number().min(0).max(64).step(1).default(0)),
  queueTimeoutMs: markVolatile(z.number().min(1).max(600_000).step(1).default(15_000)),
  circuitBreakerEnabled: markVolatile(z.boolean().default(true)),
  autoTransportFallback: markVolatile(z.boolean().default(false)),
  circuitBreakerFailureThreshold: markVolatile(z.number().min(1).max(100).step(1).default(5)),
  circuitBreakerWindowMs: markVolatile(z.number().min(1_000).max(600_000).step(1).default(60_000)),
  circuitBreakerOpenMs: markVolatile(z.number().min(1_000).max(600_000).step(1).default(30_000)),
  retryMaxRetries: markVolatile(z.number().min(0).max(10).step(1).default(0)),
  retryBaseDelayMs: markVolatile(z.number().min(0).max(60_000).step(1).default(250)),
  retryMaxDelayMs: markVolatile(z.number().min(0).max(120_000).step(1).default(2000)),
  retryJitter: markVolatile(z.number().min(0).max(1).default(0.2)),
  visibleModels: markVolatile(z.array(z.string()).default([])),
  showAllModels: markVolatile(z.boolean()),
  modelVisibility: markVolatile(z.dict(z.boolean()).default({})),
  manualModels: markVolatile(z.array(z.object({
    id: z.string(),
    enabled: z.boolean().default(true),
    name: z.string(),
    contextWindow: z.number().min(1).max(10_000_000).step(1),
    maxTokens: z.number().min(1).max(10_000_000).step(1),
    image: z.boolean(),
    thinking: z.boolean(),
    reasoningEfforts: z.array(z.string()),
    defaultReasoning: z.string(),
    tools: z.boolean(),
  })).default([])),
  modelOverrides: markVolatile(z.dict(z.object({
    contextWindow: z.number().min(1).max(10_000_000).step(1),
    image: z.boolean(),
    thinking: z.boolean(),
    reasoningEfforts: z.array(z.string()),
    defaultEffort: z.string(),
    enabled: z.boolean(),
  })).default({})),
  modelOrder: markVolatile(z.array(z.string()).default([])),
  filterModelsByPlan: markVolatile(z.boolean().default(true)),
  contextWindow: markVolatile(z.number().min(1).max(10_000_000).step(1)),
  contextWindowOverrides: markVolatile(z.dict(z.number().min(1).max(10_000_000).step(1)).default({})),
  maxOutputTokens: markVolatile(z.number().min(0).max(10_000_000).step(1)),
  temperature: markVolatile(z.number().min(0).max(2)),
  topK: markVolatile(z.number().min(1).max(1_000_000).step(1)),
  topP: markVolatile(z.number().min(0).max(1)),
  minP: markVolatile(z.number().min(0).max(1)),
  seed: markVolatile(z.number().min(0).max(4_294_967_295).step(1)),
  repeatPenalty: markVolatile(z.number().min(0).max(2)),
  repeatLastN: markVolatile(z.number().min(-1).max(1_000_000).step(1)),
  numCtx: markVolatile(z.number().min(1).max(10_000_000).step(1)),
  keepAlive: markVolatile(z.string()),
  stop: markVolatile(z.array(z.string())),
  autoRefresh: markVolatile(z.boolean().default(true)),
  refreshMinutes: markVolatile(z.number().min(0).max(10_080).step(1).default(1440)),
  accounts: markVolatile(z.array(z.object({
    label: z.string(),
    apiKeyEnv: z.string().role('credential-ref'),
    apiKey: z.string().role('secret'),
    kind: z.union(['cloud', 'local']),
    apiBase: z.string(),
    fallbackOnly: z.boolean(),
  })).default([])),
  modelAccountRules: markVolatile(z.array(z.object({
    pattern: z.string(),
    account: z.string(),
  })).default([])),
  stickySession: markVolatile(z.boolean().default(true)),
  routingStrategy: markVolatile(z.union(['ordered', 'adaptive']).default('ordered')),
  fallbackChains: markVolatile(z.array(z.object({
    pattern: z.string(),
    fallbacks: z.array(z.string()),
    enabled: z.boolean().default(true),
  })).default([])),
  activeAccount: markVolatile(z.string().default('')),
  showSidebarQuota: markVolatile(z.boolean().default(false)),
  planLabel: markVolatile(z.string().default('')),
  priceOverrides: markVolatile(z.dict(z.object({
    input: z.number().min(0),
    output: z.number().min(0),
    cacheRead: z.number().min(0),
  })).default({})),
  userAgent: markVolatile(z.string().default(DEFAULT_USER_AGENT)),
  pinnedModels: markVolatile(z.array(z.string()).default([])),
  hiddenModels: markVolatile(z.array(z.string()).default([])),
  toolPriorityPatterns: markVolatile(z.array(z.string()).default([])),
  toolExcludePatterns: markVolatile(z.array(z.string()).default([])),
  budgetGuardrails: markVolatile(z.object({
    warnQuotaPercent: z.number().default(80),
    dailyTokenLimit: z.number(),
    dailySpendUsdLimit: z.number(),
    sessionTokenLimit: z.number(),
    hardLimitAction: z.union(['warn', 'block']).default('warn'),
  }).default({})),
  webCacheTtlSec: markVolatile(z.number()),
})

export interface ResolvedConfig {
  apiKeyEnv: string
  apiKey?: string
  apiBase: string
  openAiBase: string
  usageUrl: string
  balanceUrl: string
  transport: TransportId
  modelTransports: Readonly<Record<string, TransportId>>
  requestTimeoutMs: number
  streamIdleTimeoutMs: number
  firstChunkTimeoutMs: number
  idleChunkTimeoutMs: number
  attemptTimeoutMs: number
  maxAttemptTimeoutMs: number
  maxConcurrentPerAccount: number
  queueTimeoutMs: number
  circuitBreakerEnabled: boolean
  autoTransportFallback: boolean
  circuitBreakerFailureThreshold: number
  circuitBreakerWindowMs: number
  circuitBreakerOpenMs: number
  retryMaxRetries: number
  retryBaseDelayMs: number
  retryMaxDelayMs: number
  retryJitter: number
  visibleModels: readonly string[]
  showAllModels: boolean
  modelVisibility: Readonly<Record<string, boolean>>
  manualModels: readonly ManualModel[]
  modelOverrides: Readonly<Record<string, ModelOverride>>
  modelOrder: readonly string[]
  filterModelsByPlan: boolean
  contextWindow?: number
  contextWindowOverrides: Readonly<Record<string, number>>
  maxOutputTokens?: number
  temperature?: number
  topK?: number
  topP?: number
  minP?: number
  seed?: number
  repeatPenalty?: number
  repeatLastN?: number
  numCtx?: number
  keepAlive?: string
  stop?: readonly string[]
  autoRefresh: boolean
  refreshMinutes: number
  accounts: readonly AccountConfig[]
  modelAccountRules: readonly ModelAccountRule[]
  stickySession: boolean
  routingStrategy: RoutingStrategy
  fallbackChains: readonly FallbackChain[]
  activeAccount: string
  showSidebarQuota: boolean
  planLabel: string
  priceOverrides: Readonly<Record<string, ModelPriceOverride>>
  userAgent: string
  pinnedModels: readonly string[]
  hiddenModels: readonly string[]
  toolPriorityPatterns: readonly string[]
  toolExcludePatterns: readonly string[]
  budgetGuardrails: ResolvedBudgetGuardrails
  webCacheTtlSec?: number
}

/** Read each volatile field through its live reference, if the loader installed one. */
export function unwrapVolatileConfig(config: Config): Config {
  const source = config as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(source)) {
    const value = source[key]
    out[key] = value !== null
      && typeof value === 'object'
      && typeof (value as { get?: unknown }).get === 'function'
      ? (value as { get: () => unknown }).get()
      : value
  }
  return out as Config
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback
}

function numberInRange(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined
}

function integerInRange(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) return undefined
  return value
}

function nonEmptyStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
  return out.length === 0 ? undefined : out
}

export function modelOverrideRecord(value: unknown): Record<string, ModelOverride> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, ModelOverride> = {}
  for (const [id, entry] of Object.entries(value)) {
    if (unsafeKey(id) || id === '' || id.includes('..') || typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const contextWindow = integerInRange(record.contextWindow, 1, 10_000_000)
    const efforts = Array.isArray(record.reasoningEfforts)
      ? record.reasoningEfforts.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : undefined
    const thinking = typeof record.thinking === 'boolean' ? record.thinking : undefined
    const normalizedEfforts = thinking === true && (efforts === undefined || efforts.length === 0)
      ? ['off', 'high']
      : thinking === false ? [] : efforts
    const defaultEffort = typeof record.defaultEffort === 'string' && record.defaultEffort.trim() !== ''
      ? record.defaultEffort.trim()
      : undefined
    if (contextWindow === undefined
      && typeof record.image !== 'boolean'
      && thinking === undefined
      && efforts === undefined
      && defaultEffort === undefined
      && typeof record.enabled !== 'boolean') continue
    out[id] = {
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(typeof record.image === 'boolean' ? { image: record.image } : {}),
      ...(thinking === undefined ? {} : { thinking }),
      ...(normalizedEfforts === undefined ? {} : { reasoningEfforts: normalizedEfforts }),
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
    }
  }
  return out
}

export function manualModelList(value: unknown): ManualModel[] {
  if (!Array.isArray(value)) return []
  const out: ManualModel[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    if (id === '' || id.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(id)) continue
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    const contextWindow = integerInRange(record.contextWindow, 1, 10_000_000)
    const maxTokens = integerInRange(record.maxTokens, 1, 10_000_000)
    const efforts = Array.isArray(record.reasoningEfforts)
      ? record.reasoningEfforts.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : undefined
    const thinking = typeof record.thinking === 'boolean' ? record.thinking : undefined
    const normalizedEfforts = thinking === true && (efforts === undefined || efforts.length === 0)
      ? ['off', 'high']
      : thinking === false ? [] : efforts
    const defaultReasoning = typeof record.defaultReasoning === 'string' && record.defaultReasoning.trim() !== ''
      ? record.defaultReasoning.trim()
      : undefined
    out.push({
      id,
      enabled: record.enabled !== false,
      ...(name === '' ? {} : { name }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(typeof record.image === 'boolean' ? { image: record.image } : {}),
      ...(thinking === undefined ? {} : { thinking }),
      ...(normalizedEfforts === undefined ? {} : { reasoningEfforts: normalizedEfforts }),
      ...(defaultReasoning === undefined ? {} : { defaultReasoning }),
      ...(typeof record.tools === 'boolean' ? { tools: record.tools } : {}),
    })
  }
  return out
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function unsafeKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype'
}

export function numberRecord(value: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, entry] of Object.entries(recordOf(value))) {
    if (unsafeKey(key)) continue
    if (typeof entry === 'number' && Number.isInteger(entry) && entry > 0) out[key] = entry
  }
  return out
}

export function booleanRecord(value: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const [key, entry] of Object.entries(recordOf(value))) {
    if (unsafeKey(key)) continue
    if (typeof entry === 'boolean') out[key] = entry
  }
  return out
}

export function priceRecord(value: unknown): Record<string, ModelPriceOverride> {
  const out: Record<string, ModelPriceOverride> = {}
  for (const [key, entry] of Object.entries(recordOf(value))) {
    if (unsafeKey(key)) continue
    const raw = recordOf(entry)
    const price: ModelPriceOverride = {}
    if (typeof raw.input === 'number' && raw.input >= 0) price.input = raw.input
    if (typeof raw.output === 'number' && raw.output >= 0) price.output = raw.output
    if (typeof raw.cacheRead === 'number' && raw.cacheRead >= 0) price.cacheRead = raw.cacheRead
    if (Object.keys(price).length > 0) out[key] = price
  }
  return out
}

const TRANSPORTS = new Set<TransportId>(['native', 'openai-chat'])

export function transportRecord(value: unknown): Record<string, TransportId> {
  const out: Record<string, TransportId> = {}
  for (const [key, entry] of Object.entries(recordOf(value))) {
    if (unsafeKey(key)) continue
    if (typeof entry === 'string' && TRANSPORTS.has(entry as TransportId)) {
      out[key] = entry as TransportId
    }
  }
  return out
}

export function ruleList(value: unknown): ModelAccountRule[] {
  if (!Array.isArray(value)) return []
  const out: ModelAccountRule[] = []
  for (const entry of value) {
    const raw = recordOf(entry)
    const pattern = typeof raw.pattern === 'string' ? raw.pattern.trim() : ''
    const account = typeof raw.account === 'string' ? raw.account.trim() : ''
    if (pattern !== '' && account !== '') out.push({ pattern, account })
  }
  return out
}

export function fallbackChainList(value: unknown): FallbackChain[] {
  if (!Array.isArray(value)) return []
  const out: FallbackChain[] = []
  for (const entry of value) {
    const raw = recordOf(entry)
    const pattern = typeof raw.pattern === 'string' ? raw.pattern.trim() : ''
    if (pattern === '' || !Array.isArray(raw.fallbacks)) continue
    const fallbacks: string[] = []
    for (const fallback of raw.fallbacks) {
      if (typeof fallback !== 'string') continue
      const id = fallback.trim()
      if (id !== '' && !fallbacks.includes(id)) fallbacks.push(id)
    }
    if (fallbacks.length === 0) continue
    out.push({ pattern, fallbacks, enabled: raw.enabled !== false })
  }
  return out
}

export function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const item = entry.trim()
    if (item !== '' && !out.includes(item)) out.push(item)
  }
  return out
}

export function resolveBudgetGuardrails(value: unknown): ResolvedBudgetGuardrails {
  const raw = recordOf(value)
  const warnQuotaPercent = integerInRange(raw.warnQuotaPercent, 10, 99) ?? 80
  const positiveLimit = (entry: unknown): number | undefined => (
    typeof entry === 'number' && Number.isFinite(entry) && entry > 0 ? entry : undefined
  )
  const dailyTokenLimit = positiveLimit(raw.dailyTokenLimit)
  const dailySpendUsdLimit = positiveLimit(raw.dailySpendUsdLimit)
  const sessionTokenLimit = positiveLimit(raw.sessionTokenLimit)
  return {
    warnQuotaPercent,
    ...(dailyTokenLimit === undefined ? {} : { dailyTokenLimit }),
    ...(dailySpendUsdLimit === undefined ? {} : { dailySpendUsdLimit }),
    ...(sessionTokenLimit === undefined ? {} : { sessionTokenLimit }),
    hardLimitAction: raw.hardLimitAction === 'block' ? 'block' : 'warn',
  }
}

function accountList(value: unknown): AccountConfig[] {
  if (!Array.isArray(value)) return []
  const out: AccountConfig[] = []
  for (const entry of value) {
    const raw = recordOf(entry)
    const kind: AccountKind = raw.kind === 'local' ? 'local' : 'cloud'
    const label = typeof raw.label === 'string' ? raw.label.trim() : ''
    const apiKeyEnv = typeof raw.apiKeyEnv === 'string' ? raw.apiKeyEnv.trim() : ''
    const apiKey = typeof raw.apiKey === 'string' && raw.apiKey.trim() !== '' ? raw.apiKey.trim() : undefined
    let apiBase: string | undefined
    if (typeof raw.apiBase === 'string' && raw.apiBase.trim() !== '') {
      const checked = checkEndpoint('apiBase', raw.apiBase)
      if (!checked.ok) {
        if (kind === 'local') continue
      } else {
        apiBase = checked.value
      }
    }
    if (kind === 'local' && apiBase === undefined) continue
    if (label === '' && apiKeyEnv === '' && apiKey === undefined && kind !== 'local') continue
    out.push({
      ...(label === '' ? {} : { label }),
      ...(apiKeyEnv === '' ? {} : { apiKeyEnv }),
      ...(apiKey === undefined ? {} : { apiKey }),
      kind,
      ...(apiBase === undefined ? {} : { apiBase }),
      ...(raw.fallbackOnly === true ? { fallbackOnly: true } : {}),
    })
  }
  return out
}

/** Normalize a raw config (possibly bypassing schemastery) into request facts. */
export function resolveConfig(config: Config): ResolvedConfig {
  const apiKey = typeof config.apiKey === 'string' && config.apiKey.trim() !== ''
    ? config.apiKey.trim()
    : undefined
  const visibleModels = Array.isArray(config.visibleModels)
    ? config.visibleModels.filter((id): id is string => typeof id === 'string' && id !== '')
    : []
  const temperature = numberInRange(config.temperature, 0, 2)
  const topK = integerInRange(config.topK, 1, 1_000_000)
  const topP = numberInRange(config.topP, 0, 1)
  const minP = numberInRange(config.minP, 0, 1)
  const seed = integerInRange(config.seed, 0, 4_294_967_295)
  const repeatPenalty = numberInRange(config.repeatPenalty, 0, 2)
  const repeatLastN = integerInRange(config.repeatLastN, -1, 1_000_000)
  const numCtx = integerInRange(config.numCtx, 1, 10_000_000)
  const stop = nonEmptyStrings(config.stop)
  const requestTimeoutMs = positiveInt(config.requestTimeoutMs, 300_000)
  const streamIdleTimeoutMs = positiveInt(config.streamIdleTimeoutMs, 300_000)
  const attemptTimeoutMs = typeof config.attemptTimeoutMs === 'number'
    && Number.isInteger(config.attemptTimeoutMs)
    && config.attemptTimeoutMs >= 0
    && config.attemptTimeoutMs <= 3_600_000
    ? config.attemptTimeoutMs
    : 0
  const firstChunkTimeoutMs = positiveInt(
    config.firstChunkTimeoutMs,
    attemptTimeoutMs > 0 ? attemptTimeoutMs : streamIdleTimeoutMs,
  )
  const idleChunkTimeoutMs = positiveInt(config.idleChunkTimeoutMs, streamIdleTimeoutMs)
  const maxAttemptTimeoutMs = typeof config.maxAttemptTimeoutMs === 'number'
    && Number.isInteger(config.maxAttemptTimeoutMs)
    && config.maxAttemptTimeoutMs >= 0
    && config.maxAttemptTimeoutMs <= 3_600_000
    ? config.maxAttemptTimeoutMs
    : attemptTimeoutMs
  return {
    apiKeyEnv: typeof config.apiKeyEnv === 'string' && config.apiKeyEnv.trim() !== ''
      ? config.apiKeyEnv.trim()
      : DEFAULT_API_KEY_ENV,
    ...(apiKey === undefined ? {} : { apiKey }),
    apiBase: endpointOr(config.apiBase, 'apiBase', DEFAULT_API_BASE),
    openAiBase: endpointOr(config.openAiBase, 'openAiBase', DEFAULT_OPENAI_BASE),
    usageUrl: endpointOr(config.usageUrl, 'usageUrl', DEFAULT_USAGE_URL),
    balanceUrl: endpointOr(config.balanceUrl, 'balanceUrl', DEFAULT_BALANCE_URL),
    transport: config.transport === 'openai-chat' ? 'openai-chat' : 'native',
    modelTransports: transportRecord(config.modelTransports),
    requestTimeoutMs,
    streamIdleTimeoutMs,
    firstChunkTimeoutMs,
    idleChunkTimeoutMs,
    attemptTimeoutMs,
    maxAttemptTimeoutMs,
    maxConcurrentPerAccount: typeof config.maxConcurrentPerAccount === 'number'
      && Number.isInteger(config.maxConcurrentPerAccount)
      && config.maxConcurrentPerAccount >= 0
      && config.maxConcurrentPerAccount <= 64
      ? config.maxConcurrentPerAccount
      : 0,
    queueTimeoutMs: positiveInt(config.queueTimeoutMs, 15_000),
    circuitBreakerEnabled: config.circuitBreakerEnabled !== false,
    autoTransportFallback: config.autoTransportFallback === true,
    circuitBreakerFailureThreshold: positiveInt(config.circuitBreakerFailureThreshold, 5),
    circuitBreakerWindowMs: positiveInt(config.circuitBreakerWindowMs, 60_000),
    circuitBreakerOpenMs: positiveInt(config.circuitBreakerOpenMs, 30_000),
    retryMaxRetries: typeof config.retryMaxRetries === 'number'
      && Number.isInteger(config.retryMaxRetries)
      && config.retryMaxRetries >= 0
      && config.retryMaxRetries <= 10
      ? config.retryMaxRetries
      : 0,
    retryBaseDelayMs: positiveInt(config.retryBaseDelayMs, 250),
    retryMaxDelayMs: positiveInt(config.retryMaxDelayMs, 2000),
    retryJitter: typeof config.retryJitter === 'number' && config.retryJitter >= 0 && config.retryJitter <= 1
      ? config.retryJitter
      : 0.2,
    visibleModels,
    showAllModels: config.showAllModels === true
      ? true
      : config.showAllModels === false ? false : visibleModels.length === 0,
    modelVisibility: booleanRecord(config.modelVisibility),
    manualModels: manualModelList(config.manualModels),
    modelOverrides: modelOverrideRecord(config.modelOverrides),
    modelOrder: Array.isArray(config.modelOrder)
      ? config.modelOrder.filter((id): id is string => typeof id === 'string' && id !== '')
      : [],
    filterModelsByPlan: config.filterModelsByPlan !== false,
    ...(typeof config.contextWindow === 'number'
      && Number.isInteger(config.contextWindow)
      && config.contextWindow > 0
      ? { contextWindow: config.contextWindow }
      : {}),
    contextWindowOverrides: numberRecord(config.contextWindowOverrides),
    ...(typeof config.maxOutputTokens === 'number'
      && Number.isInteger(config.maxOutputTokens)
      && config.maxOutputTokens >= 0
      ? { maxOutputTokens: config.maxOutputTokens }
      : {}),
    ...(temperature === undefined ? {} : { temperature }),
    ...(topK === undefined ? {} : { topK }),
    ...(topP === undefined ? {} : { topP }),
    ...(minP === undefined ? {} : { minP }),
    ...(seed === undefined ? {} : { seed }),
    ...(repeatPenalty === undefined ? {} : { repeatPenalty }),
    ...(repeatLastN === undefined ? {} : { repeatLastN }),
    ...(numCtx === undefined ? {} : { numCtx }),
    ...(typeof config.keepAlive === 'string' && config.keepAlive.trim() !== '' ? { keepAlive: config.keepAlive.trim() } : {}),
    ...(stop === undefined ? {} : { stop }),
    autoRefresh: config.autoRefresh !== false,
    refreshMinutes: typeof config.refreshMinutes === 'number'
      && Number.isInteger(config.refreshMinutes)
      && config.refreshMinutes >= 0
      && config.refreshMinutes <= 10_080
      ? config.refreshMinutes
      : 1440,
    accounts: accountList(config.accounts),
    modelAccountRules: ruleList(config.modelAccountRules),
    stickySession: config.stickySession !== false,
    routingStrategy: config.routingStrategy === 'adaptive' ? 'adaptive' : 'ordered',
    fallbackChains: fallbackChainList(config.fallbackChains),
    activeAccount: typeof config.activeAccount === 'string' ? config.activeAccount : '',
    showSidebarQuota: config.showSidebarQuota === true,
    planLabel: typeof config.planLabel === 'string' ? config.planLabel.trim() : '',
    priceOverrides: priceRecord(config.priceOverrides),
    userAgent: typeof config.userAgent === 'string' && config.userAgent !== ''
      ? config.userAgent
      : DEFAULT_USER_AGENT,
    pinnedModels: stringList(config.pinnedModels),
    hiddenModels: stringList(config.hiddenModels),
    toolPriorityPatterns: stringList(config.toolPriorityPatterns),
    toolExcludePatterns: stringList(config.toolExcludePatterns),
    budgetGuardrails: resolveBudgetGuardrails(config.budgetGuardrails),
    ...(typeof config.webCacheTtlSec === 'number'
      && Number.isInteger(config.webCacheTtlSec)
      && config.webCacheTtlSec >= 0
      && config.webCacheTtlSec <= 86_400
      ? { webCacheTtlSec: config.webCacheTtlSec }
      : {}),
  }
}
