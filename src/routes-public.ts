import type {
  FallbackChain,
  ManualModel,
  ModelOverride,
  ModelPriceOverride,
  ResolvedBudgetGuardrails,
  ResolvedConfig,
  RoutingStrategy,
  TransportId,
} from './config.ts'
import { sanitizeUrl } from './sanitize.ts'

export interface PublicConfig {
  apiKeyEnv: string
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
  contextWindow: number | null
  contextWindowOverrides: Readonly<Record<string, number>>
  maxOutputTokens: number | null
  temperature: number | null
  topK: number | null
  topP: number | null
  minP: number | null
  seed: number | null
  repeatPenalty: number | null
  repeatLastN: number | null
  numCtx: number | null
  keepAlive: string
  stop: readonly string[]
  autoRefresh: boolean
  refreshMinutes: number
  accounts: ReadonlyArray<{
    label: string
    apiKeyEnv: string
    kind?: 'cloud' | 'local'
    apiBase?: string
    fallbackOnly?: boolean
  }>
  modelAccountRules: ReadonlyArray<{ pattern: string; account: string }>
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
  webCacheTtlSec: number | null
}

export function publicConfig(config: ResolvedConfig): PublicConfig {
  return {
    apiKeyEnv: config.apiKeyEnv,
    apiBase: sanitizeUrl(config.apiBase),
    openAiBase: sanitizeUrl(config.openAiBase),
    usageUrl: sanitizeUrl(config.usageUrl),
    balanceUrl: sanitizeUrl(config.balanceUrl),
    transport: config.transport,
    modelTransports: config.modelTransports,
    requestTimeoutMs: config.requestTimeoutMs,
    streamIdleTimeoutMs: config.streamIdleTimeoutMs,
    firstChunkTimeoutMs: config.firstChunkTimeoutMs,
    idleChunkTimeoutMs: config.idleChunkTimeoutMs,
    attemptTimeoutMs: config.attemptTimeoutMs,
    maxAttemptTimeoutMs: config.maxAttemptTimeoutMs,
    maxConcurrentPerAccount: config.maxConcurrentPerAccount,
    queueTimeoutMs: config.queueTimeoutMs,
    circuitBreakerEnabled: config.circuitBreakerEnabled,
    autoTransportFallback: config.autoTransportFallback,
    circuitBreakerFailureThreshold: config.circuitBreakerFailureThreshold,
    circuitBreakerWindowMs: config.circuitBreakerWindowMs,
    circuitBreakerOpenMs: config.circuitBreakerOpenMs,
    retryMaxRetries: config.retryMaxRetries,
    retryBaseDelayMs: config.retryBaseDelayMs,
    retryMaxDelayMs: config.retryMaxDelayMs,
    retryJitter: config.retryJitter,
    visibleModels: config.visibleModels,
    showAllModels: config.showAllModels,
    modelVisibility: config.modelVisibility,
    manualModels: config.manualModels,
    modelOverrides: config.modelOverrides,
    modelOrder: config.modelOrder,
    filterModelsByPlan: config.filterModelsByPlan,
    contextWindow: config.contextWindow ?? null,
    contextWindowOverrides: config.contextWindowOverrides,
    maxOutputTokens: config.maxOutputTokens ?? null,
    temperature: config.temperature ?? null,
    topK: config.topK ?? null,
    topP: config.topP ?? null,
    minP: config.minP ?? null,
    seed: config.seed ?? null,
    repeatPenalty: config.repeatPenalty ?? null,
    repeatLastN: config.repeatLastN ?? null,
    numCtx: config.numCtx ?? null,
    keepAlive: config.keepAlive ?? '',
    stop: config.stop ?? [],
    autoRefresh: config.autoRefresh,
    refreshMinutes: config.refreshMinutes,
    accounts: config.accounts.map((account) => ({
      label: typeof account.label === 'string' ? account.label : '',
      apiKeyEnv: typeof account.apiKeyEnv === 'string' ? account.apiKeyEnv : '',
      ...(account.kind === 'local' ? { kind: 'local' as const } : {}),
      ...(typeof account.apiBase === 'string' ? { apiBase: sanitizeUrl(account.apiBase) } : {}),
      ...(account.fallbackOnly === true ? { fallbackOnly: true } : {}),
    })),
    modelAccountRules: config.modelAccountRules.map((rule) => ({
      pattern: rule.pattern,
      account: rule.account,
    })),
    stickySession: config.stickySession,
    routingStrategy: config.routingStrategy,
    fallbackChains: config.fallbackChains.map((chain) => ({
      pattern: chain.pattern,
      fallbacks: [...chain.fallbacks],
      enabled: chain.enabled !== false,
    })),
    activeAccount: config.activeAccount,
    showSidebarQuota: config.showSidebarQuota,
    planLabel: config.planLabel,
    priceOverrides: config.priceOverrides,
    userAgent: config.userAgent,
    pinnedModels: config.pinnedModels,
    hiddenModels: config.hiddenModels,
    toolPriorityPatterns: config.toolPriorityPatterns,
    toolExcludePatterns: config.toolExcludePatterns,
    budgetGuardrails: config.budgetGuardrails,
    webCacheTtlSec: config.webCacheTtlSec ?? null,
  }
}
