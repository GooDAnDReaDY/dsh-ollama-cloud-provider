export type TransportId = 'native' | 'openai-chat'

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
  manualModels: ManualModel[]
  modelOverrides: Record<string, ModelOverride>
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
  routingStrategy: 'ordered' | 'adaptive'
  fallbackChains: ReadonlyArray<{ pattern: string; fallbacks: readonly string[]; enabled?: boolean }>
  activeAccount: string
  showSidebarQuota: boolean
  planLabel: string
  priceOverrides: Readonly<Record<string, { input?: number; output?: number; cacheRead?: number }>>
  userAgent: string
  pinnedModels?: readonly string[]
  hiddenModels?: readonly string[]
  toolPriorityPatterns?: readonly string[]
  toolExcludePatterns?: readonly string[]
  budgetGuardrails?: {
    warnQuotaPercent?: number
    dailyTokenLimit?: number | null
    dailySpendUsdLimit?: number | null
    sessionTokenLimit?: number | null
    hardLimitAction?: 'warn' | 'block'
  }
  webCacheTtlSec?: number | null
}

export interface RoutingTraceRow {
  at: number
  provider: string
  model: string
  account: string
  reason: 'rule' | 'sticky' | 'pinned' | 'default' | 'rotation' | 'adaptive'
  fallback: boolean
  ok: boolean
  error?: string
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

export interface ModelOverride {
  contextWindow?: number
  image?: boolean
  thinking?: boolean
  reasoningEfforts?: string[]
  defaultEffort?: string
  enabled?: boolean
}

export interface ModelRow {
  id: string
  name: string
  description: string
  transport: TransportId
  contextWindow: number
  maxTokens: number
  free: boolean
  cost: { input: number; output: number; cacheRead: number; free: boolean; priced: boolean }
  available: boolean
  input: readonly string[]
  reasoning: readonly string[]
  defaultReasoning: string | null
  tools: boolean
  visible: boolean
  pinned?: boolean
  hidden?: boolean
  local?: boolean
}

export interface ToolBudgetState {
  toolsTotal: number
  toolsSent: number
  toolsDroppedCount: number
  toolsDroppedSample: string[]
}

export interface BudgetState {
  day: string
  dailyTokens: number
  dailySpendUsd: number
  sessionTokens: number
  sessionId: string
  limits: {
    warnQuotaPercent: number
    dailyTokenLimit?: number
    dailySpendUsdLimit?: number
    sessionTokenLimit?: number
    hardLimitAction: 'warn' | 'block'
  }
  warnings: string[]
}

export interface WebCacheStats {
  webSearchCalls: number
  webFetchCalls: number
  webCacheHits: number
}

export interface UsageWindow {
  percentUsed: number
  resetsAt?: string
  status?: string
}

export interface UsageTotals {
  requests: number
  usd: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
}

export interface CreditBalance {
  includedRemaining: number
  includedAllowance: number
  purchased: number
  periodFrom?: string
  periodUntil?: string
}

export interface UsageReport {
  kind: 'credits' | 'legacy'
  credits?: CreditBalance
  legacy?: { fiveHour?: UsageWindow; weekly?: UsageWindow }
  windows: {
    d24?: UsageTotals
    d7?: UsageTotals
    d30?: UsageTotals
    session?: UsageTotals
    weekly?: UsageTotals
    monthly?: UsageTotals
  }
  byModel: Array<{ model: string } & UsageTotals>
  byWindow?: Partial<Record<'24h' | '7d' | '30d', Array<{ model: string } & UsageTotals>>>
  range: '24h' | '7d' | '30d'
}

export interface UsageState {
  report?: UsageReport
  error?: string
  checkedAt: number
  stale?: boolean
}

export interface AccountRow {
  label: string
  ref: string
  default: boolean
  configured: boolean
  source: string
  active: boolean
  coolingUntil: number
  mark: string
  healthScore?: number | null
  usage: UsageState | null
  kind?: 'cloud' | 'local'
  apiBase?: string
  fallbackOnly?: boolean
}

export interface AccountProbeRow {
  accountId: string
  label: string
  ok: boolean
  httpStatus: number | null
  latencyMs: number
  cooldownUntil: number
  cooldownReason: string
  modelScopedCooldownsCount: number
  errorSummary: string
}

export interface AccountProbeResult {
  ok: boolean
  results: AccountProbeRow[]
}

export interface HostState {
  config: PublicConfig
  key: { configured: boolean; writable: boolean; source?: string }
  accounts: AccountRow[]
  models: ModelRow[]
  usage: UsageState | null
  routing: RoutingTraceRow[]
  tools?: ToolBudgetState | null
  budget?: BudgetState | null
  revision?: number
  configWritable?: boolean
}

export interface ServiceStatus {
  ok: boolean
  status: number | null
  latencyMs: number
  checkedAt: string
  error?: string
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: {
      accept: 'application/json',
      ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(init?.headers ?? {}),
    },
  })
  const body = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
  return body as T
}

export function fetchState(): Promise<HostState> {
  return call<HostState>('/dsh-ollama/state')
}

export function fetchServiceStatus(): Promise<ServiceStatus> {
  return call<ServiceStatus>('/dsh-ollama/status')
}

export function refreshState(): Promise<HostState> {
  return call<HostState>('/dsh-ollama/refresh', { method: 'POST', body: '{}' })
}

export function refreshModels(): Promise<HostState> {
  return call<HostState>('/dsh-ollama/models/refresh', { method: 'POST', body: '{}' })
}

export interface DiscoveryResult {
  base: string
  models: string[]
}

export function discoverModels(apiBase: string, apiKey: string): Promise<DiscoveryResult> {
  return call<DiscoveryResult>('/dsh-ollama/discover', {
    method: 'POST',
    body: JSON.stringify({ apiBase, apiKey }),
  })
}

export function resetCooldowns(accountId?: string): Promise<{ ok: true; accountId?: string }> {
  return call('/dsh-ollama/cooldowns/reset', {
    method: 'POST',
    body: JSON.stringify(accountId === undefined || accountId === '' ? {} : { accountId }),
  })
}

export function probeAccounts(accountId?: string): Promise<AccountProbeResult> {
  return call<AccountProbeResult>('/dsh-ollama/accounts/probe', {
    method: 'POST',
    body: JSON.stringify(accountId === undefined || accountId === '' ? {} : { accountId }),
  })
}

export function saveConfig(patch: Record<string, unknown>): Promise<{ ok: true }> {
  return call('/dsh-ollama/config', { method: 'POST', body: JSON.stringify({ patch }) })
}

export function fetchUsage(range: '24h' | '7d' | '30d'): Promise<UsageState> {
  return call(`/dsh-ollama/usage?range=${encodeURIComponent(range)}`)
}

export interface UpdateStatus {
  packageName: string
  currentVersion: string
  latestVersion?: string
  latestCheckFailed: boolean
  updateAvailable: boolean
  profileName: string
  canAutoUpdate: boolean
  updatedVersion?: string
  restartRequired?: boolean
}

export function fetchUpdate(): Promise<UpdateStatus> {
  return call<UpdateStatus>('/dsh-ollama/update')
}

export function installUpdate(): Promise<UpdateStatus> {
  return call<UpdateStatus>('/dsh-ollama/update', {
    method: 'POST',
    headers: { 'x-dsh-plugin-update': '1' },
    body: '{}',
  })
}

export function saveKey(ref: string, key: string): Promise<{ ok: true }> {
  return call('/dsh-ollama/key', { method: 'POST', body: JSON.stringify({ ref, key }) })
}

export function clearKey(ref: string): Promise<{ ok: true }> {
  return call('/dsh-ollama/key/clear', { method: 'POST', body: JSON.stringify({ ref }) })
}

export interface TestResult {
  ok: boolean
  model: string
  provider: string
  latencyMs: number
  text?: string
  finish?: unknown
  error?: string
}

export interface ModelUsageRow {
  provider: string
  model: string
  sessions: number
  turns: number
  steps: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cost: number
  priced: boolean
  partial: boolean
  free: boolean
  llmMs: number
  ttftMs: number
  ttftSteps: number
  decodeMs: number
}

export interface AnalyticsSummary {
  sessions: number
  requests: number
  tokens: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number | null
  cacheReadTokens: number
  cacheWriteTokens: number
  cost: number
  priced: boolean
  partial: boolean
  free: boolean
  avgTtftMs: number | null
  avgLatencyMs: number | null
  errors: number | null
  successRate: number | null
}

export interface DayUsageRow {
  date: string
  sessions: number
  requests: number
  tokens: number
  cost: number
  priced: boolean
  partial: boolean
  free: boolean
  avgTtftMs: number | null
}

export interface SessionUsageRow {
  id: string
  provider: string
  model: string
  at: number
  requests: number
  tokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cost: number
  priced: boolean
  partial: boolean
  free: boolean
  avgTtftMs: number | null
  avgLatencyMs: number | null
}

export interface ModelRequestHeatmap {
  provider: string
  model: string
  total: number
  hours: number[]
  grid: number[][]
}

export interface AccountRequestHeatmap {
  account: string
  total: number
  errors: number
  avgLatencyMs: number | null
  avgTtftMs: number | null
  hours: number[]
  grid: number[][]
}

export interface RequestHeatmap {
  since: number
  total: number
  hours: number[]
  grid: number[][]
  firstAt: number | null
  lastAt: number | null
  models: ModelRequestHeatmap[]
  accounts: AccountRequestHeatmap[]
}

export interface AnalyticsReport {
  since: number
  scannedSessions: number
  matchedSessions: number
  models: ModelUsageRow[]
  summary: AnalyticsSummary
  days: DayUsageRow[]
  sessions: SessionUsageRow[]
  truncated?: boolean
  totalFiles?: number
  heatmap?: RequestHeatmap
  web?: WebCacheStats
  webSearchCalls?: number
  webFetchCalls?: number
  webCacheHits?: number
}

export function fetchAnalytics(days = 30): Promise<AnalyticsReport> {
  return call(`/dsh-ollama/analytics?days=${encodeURIComponent(String(days))}`)
}

export function testConnection(model: string): Promise<TestResult> {
  return call('/dsh-ollama/test', { method: 'POST', body: JSON.stringify({ model }) })
}

export interface ModelPingResult {
  ok: boolean
  modelId: string
  accountLabel: string
  transport: TransportId
  ttftMs: number | null
  totalMs: number
  httpStatus: number
  errorSummary?: string
}

export function pingModel(
  modelId: string,
  options?: { accountId?: string; transport?: TransportId },
): Promise<ModelPingResult> {
  return call('/dsh-ollama/models/ping', {
    method: 'POST',
    body: JSON.stringify({
      modelId,
      ...(options?.accountId === undefined ? {} : { accountId: options.accountId }),
      ...(options?.transport === undefined ? {} : { transport: options.transport }),
    }),
  })
}

export interface PortableConfigExport {
  schemaVersion: 1
  exportedAt: string
  pluginVersion: string
  modelOverrides: Record<string, unknown>
  accountRules: Array<{ pattern: string; account: string }>
  accountLabels: string[]
  pinnedModels: string[]
  hiddenModels: string[]
  fallbackChains: Array<{ pattern: string; fallbacks: string[]; enabled?: boolean }>
  profiles: unknown[]
  toolPriorityPatterns: string[]
  toolExcludePatterns: string[]
  budgetGuardrails: Record<string, unknown>
  showSidebarQuota: boolean
  defaultTransport: TransportId
}

export interface PortableImportChange {
  field: string
  before: unknown
  after: unknown
}

export interface PortableImportResult {
  ok: boolean
  dryRun: boolean
  applied?: boolean
  changes: PortableImportChange[]
  warnings: string[]
}

export function exportConfig(): Promise<PortableConfigExport> {
  return call('/dsh-ollama/config/export')
}

export function importConfig(document: unknown, dryRun: boolean): Promise<PortableImportResult> {
  return call('/dsh-ollama/config/import', {
    method: 'POST',
    body: JSON.stringify({ dryRun, document }),
  })
}

export interface DiagnosticsReport {
  generatedAt: string
  pluginVersion: string
  nodeVersion: string
  platform: string
  dshHostVersion: string | null
  defaultTransport: string
  showSidebarQuota: boolean
  accountCount: number
  accountRulesCount: number
  modelOverridesCount: number
  health: {
    ok: boolean
    circuit: { state?: string; consecutiveFailures?: number; openUntil?: number | null; retryAfterSec?: number }
  }
  cooldowns: Array<{ reason: string; remainingMs: number }>
  catalogCache: { ageMs: number; modelCount: number } | null
  recentRequests: Array<{
    at: number
    model: string
    ok?: boolean
    error?: string
    ttftMs?: number
    toolsDroppedCount: number
  }>
  markdown: string
}

export function fetchDiagnostics(): Promise<DiagnosticsReport> {
  return call('/dsh-ollama/diagnostics')
}
