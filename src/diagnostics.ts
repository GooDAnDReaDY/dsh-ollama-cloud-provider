import { loadCatalogSnapshot } from './catalog-cache.ts'
import { PLUGIN_VERSION, type ResolvedConfig } from './config.ts'
import { readRecentRequests, type RecentRequestEntry } from './request-log.ts'
import { sanitizeDiagnosticValue, sanitizeDiagnosticsText } from './sanitize.ts'

const MAX_DIAGNOSTICS_BYTES = 32 * 1024

export interface DiagnosticsCircuit {
  state?: string
  consecutiveFailures?: number
  openUntil?: number | null
  retryAfterSec?: number
}

export interface DiagnosticsAdapter {
  circuitState?: () => DiagnosticsCircuit
  cooldownSummary?: (now?: number) => Array<{ reason: string; remainingMs: number }>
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
    circuit: DiagnosticsCircuit
  }
  cooldowns: Array<{ reason: string; remainingMs: number }>
  catalogCache: {
    ageMs: number
    modelCount: number
  } | null
  recentRequests: RecentRequestEntry[]
  markdown: string
}

export interface DiagnosticsInput {
  generatedAt?: string
  pluginVersion?: string
  nodeVersion?: string
  platform?: string
  dshHostVersion?: string | null
  defaultTransport: string
  showSidebarQuota: boolean
  accountCount: number
  accountRulesCount: number
  modelOverridesCount: number
  circuit: DiagnosticsCircuit
  cooldowns: readonly { reason: string; remainingMs: number }[]
  catalogCache: { ageMs: number; modelCount: number } | null
  recentRequests: readonly RecentRequestEntry[]
}

function hostVersion(): string | null {
  const raw = process.env.DSH_VERSION ?? process.env.DSH_HOST_VERSION
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  return /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(value) ? value : null
}

function duration(ms: number): string {
  const value = Math.max(0, Math.trunc(ms))
  if (value >= 3_600_000) return `${Math.round(value / 3_600_000)}h`
  if (value >= 60_000) return `${Math.round(value / 60_000)}m`
  if (value >= 1_000) return `${Math.round(value / 1_000)}s`
  return `${value}ms`
}

function truncateText(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  if (maxBytes <= 24) {
    let cut = 0
    for (const char of text) {
      if (Buffer.byteLength(`${text.slice(0, cut)}${char}`, 'utf8') > maxBytes) break
      cut += char.length
    }
    return text.slice(0, cut)
  }
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes - 24) lo = mid
    else hi = mid - 1
  }
  return `${text.slice(0, lo)}\n… (truncated)`
}

function formatRequestTime(at: number): string {
  const date = new Date(at)
  return Number.isNaN(date.getTime()) ? 'invalid' : date.toISOString()
}

function renderMarkdown(report: Omit<DiagnosticsReport, 'markdown'>): string {
  const lines = [
    '## Ollama Cloud diagnostics',
    '',
    `- Generated: ${report.generatedAt}`,
    `- Plugin: ${report.pluginVersion}`,
    `- Node: ${report.nodeVersion}`,
    `- Platform: ${report.platform}`,
    `- DSH host: ${report.dshHostVersion ?? 'unknown'}`,
    '',
    '### Configuration',
    `- Default transport: ${report.defaultTransport}`,
    `- Sidebar quota: ${report.showSidebarQuota ? 'on' : 'off'}`,
    `- Accounts: ${report.accountCount}`,
    `- Account rules: ${report.accountRulesCount}`,
    `- Model overrides: ${report.modelOverridesCount}`,
    '',
    '### Runtime',
    `- Health: ${report.health.ok ? 'ok' : 'degraded'}`,
    `- Circuit: ${report.health.circuit.state ?? 'unknown'} (failures: ${report.health.circuit.consecutiveFailures ?? 0}, retry after: ${report.health.circuit.retryAfterSec ?? 0}s)`,
    `- Cooldowns: ${report.cooldowns.length === 0
      ? 'none'
      : report.cooldowns.map((entry) => `${entry.reason} ${duration(entry.remainingMs)}`).join(', ')}`,
    `- Catalog cache: ${report.catalogCache === null
      ? 'none'
      : `${report.catalogCache.modelCount} models, age ${duration(report.catalogCache.ageMs)}`}`,
    '',
    '### Recent requests',
  ]
  if (report.recentRequests.length === 0) {
    lines.push('- none')
  } else {
    lines.push('| Time | Model | Status | Error | TTFT ms | Tools dropped |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const entry of report.recentRequests) {
      const time = formatRequestTime(entry.at)
      const status = entry.ok === true ? 'ok' : entry.ok === false ? 'failed' : 'unknown'
      lines.push(`| ${time} | ${entry.model} | ${status} | ${entry.error ?? ''} | ${entry.ttftMs ?? ''} | ${entry.toolsDroppedCount} |`)
    }
  }
  return lines.join('\n')
}

export function buildDiagnostics(input: DiagnosticsInput): DiagnosticsReport {
  const raw = {
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    pluginVersion: input.pluginVersion ?? PLUGIN_VERSION,
    nodeVersion: input.nodeVersion ?? process.version,
    platform: input.platform ?? process.platform,
    dshHostVersion: input.dshHostVersion === undefined ? hostVersion() : input.dshHostVersion,
    defaultTransport: input.defaultTransport,
    showSidebarQuota: input.showSidebarQuota,
    accountCount: input.accountCount,
    accountRulesCount: input.accountRulesCount,
    modelOverridesCount: input.modelOverridesCount,
    health: {
      ok: input.circuit.state !== 'open',
      circuit: {
        state: input.circuit.state,
        consecutiveFailures: input.circuit.consecutiveFailures,
        openUntil: input.circuit.openUntil,
        retryAfterSec: input.circuit.retryAfterSec,
      },
    },
    cooldowns: input.cooldowns.map((entry) => ({ ...entry })),
    catalogCache: input.catalogCache === null ? null : { ...input.catalogCache },
    recentRequests: input.recentRequests.slice(-10).map((entry) => ({
      ...entry,
      model: sanitizeDiagnosticsText(entry.model, 200),
      ...(entry.error === undefined ? {} : { error: sanitizeDiagnosticsText(entry.error, 300) }),
    })),
  }
  const once = sanitizeDiagnosticValue(raw) as Omit<DiagnosticsReport, 'markdown'>
  const twice = sanitizeDiagnosticValue(once) as Omit<DiagnosticsReport, 'markdown'>
  let markdown = truncateText(
    sanitizeDiagnosticsText(sanitizeDiagnosticsText(renderMarkdown(twice))),
    MAX_DIAGNOSTICS_BYTES,
  )
  let report: DiagnosticsReport = { ...twice, markdown }
  for (let attempt = 0; attempt < 8 && Buffer.byteLength(JSON.stringify(report), 'utf8') > MAX_DIAGNOSTICS_BYTES; attempt += 1) {
    markdown = truncateText(markdown, Math.floor(Buffer.byteLength(markdown, 'utf8') * 0.7))
    report = { ...twice, markdown }
  }
  if (Buffer.byteLength(JSON.stringify(report), 'utf8') > MAX_DIAGNOSTICS_BYTES) {
    report = {
      ...twice,
      recentRequests: twice.recentRequests.slice(-5).map((entry) => ({
        ...entry,
        model: sanitizeDiagnosticsText(entry.model, 80),
        ...(entry.error === undefined ? {} : { error: sanitizeDiagnosticsText(entry.error, 120) }),
      })),
      markdown: '',
    }
  }
  return report
}

/** Collect sanitized diagnostics from live config, adapter, catalog cache and request log. */
export async function collectDiagnostics(
  config: ResolvedConfig,
  adapter: DiagnosticsAdapter,
  options?: { now?: number; recentRequests?: readonly RecentRequestEntry[]; catalogCache?: { ageMs: number; modelCount: number } | null },
): Promise<DiagnosticsReport> {
  const now = options?.now ?? Date.now()
  const snapshot = options?.catalogCache !== undefined
    ? options.catalogCache
    : await loadCatalogSnapshot(config.apiBase).then((value) => value === undefined
      ? null
      : { ageMs: Math.max(0, now - value.at), modelCount: value.ids.length })
  const recentRequests = options?.recentRequests ?? await readRecentRequests(10)
  return buildDiagnostics({
    generatedAt: new Date(now).toISOString(),
    pluginVersion: PLUGIN_VERSION,
    nodeVersion: process.version,
    platform: process.platform,
    defaultTransport: config.transport,
    showSidebarQuota: config.showSidebarQuota,
    accountCount: config.accounts.length + 1,
    accountRulesCount: config.modelAccountRules.length,
    modelOverridesCount: Object.keys(config.modelOverrides).length,
    circuit: adapter.circuitState?.() ?? { state: 'closed', consecutiveFailures: 0, openUntil: null, retryAfterSec: 0 },
    cooldowns: adapter.cooldownSummary?.(now) ?? [],
    catalogCache: snapshot,
    recentRequests,
  })
}
