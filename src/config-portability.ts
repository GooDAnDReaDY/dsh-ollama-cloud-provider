import { PLUGIN_VERSION, type FallbackChain, type ModelAccountRule, type ModelOverride, type ResolvedConfig, type TransportId } from './config.ts'
import { accountLabel } from './credentials.ts'
import { checkEndpoint } from './endpoints.ts'
import {
  cleanFallbackChains,
  cleanModelAccountRules,
  cleanModelOverrides,
} from './routes-values.ts'

export const PORTABLE_SCHEMA_VERSION = 1
const MAX_IMPORT_BYTES = 128 * 1024
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const URL_FIELDS = new Set(['apiBase', 'openAiBase', 'usageUrl', 'balanceUrl'])
const NON_URL_SECTIONS = new Set([
  'modelOverrides',
  'profiles',
  'toolPriorityPatterns',
  'toolExcludePatterns',
  'budgetGuardrails',
  'accountRules',
  'accountLabels',
  'pinnedModels',
  'hiddenModels',
  'fallbackChains',
])
const TRANSPORTS = new Set<TransportId>(['native', 'openai-chat'])

export class PortableConfigError extends Error {}

export interface PortableConfigDocument {
  schemaVersion: 1
  exportedAt: string
  pluginVersion: string
  modelOverrides: Record<string, ModelOverride>
  accountRules: ModelAccountRule[]
  accountLabels: string[]
  pinnedModels: string[]
  hiddenModels: string[]
  fallbackChains: FallbackChain[]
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
  patch: Record<string, unknown>
  changes: PortableImportChange[]
  warnings: string[]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertSafeKeys(value: unknown, path = 'document'): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertSafeKeys(entry, `${path}[${index}]`))
    return
  }
  if (!isObject(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (UNSAFE_KEYS.has(key)) throw new PortableConfigError(`unsafe key "${key}" at ${path}`)
    assertSafeKeys(entry, `${path}.${key}`)
  }
}

function collectUrls(value: unknown, out: Map<string, string>, path = 'document'): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectUrls(entry, out, `${path}[${index}]`))
    return
  }
  if (!isObject(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (URL_FIELDS.has(key)) {
      const checked = checkEndpoint(key, entry)
      if (!checked.ok || checked.value === undefined) {
        throw new PortableConfigError(checked.error ?? `invalid ${key}`)
      }
      if (!out.has(key)) out.set(key, checked.value)
      continue
    }
    if (NON_URL_SECTIONS.has(key)) continue
    collectUrls(entry, out, `${path}.${key}`)
  }
}

function cleanIdList(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new PortableConfigError(`${field} must be an array of strings`)
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new PortableConfigError(`${field} must contain non-empty strings`)
    }
    const id = entry.trim()
    if (!out.includes(id)) out.push(id)
  }
  return out
}

function cleanStringList(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new PortableConfigError(`${field} must be an array of strings`)
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') throw new PortableConfigError(`${field} must contain strings`)
    if (entry.trim() !== '') out.push(entry.trim())
  }
  return out
}

function exportAccountLabels(config: ResolvedConfig): string[] {
  const labels = ['default', ...config.accounts.map((account, index) => accountLabel(account.label, index))]
  return [...new Set(labels)]
}

export function exportPortableConfig(config: ResolvedConfig, now = new Date()): PortableConfigDocument {
  const hiddenModels = Object.entries(config.modelVisibility)
    .filter(([, visible]) => visible === false)
    .map(([id]) => id)
  return {
    schemaVersion: PORTABLE_SCHEMA_VERSION,
    exportedAt: now.toISOString(),
    pluginVersion: PLUGIN_VERSION,
    modelOverrides: cleanModelOverrides(config.modelOverrides),
    accountRules: cleanModelAccountRules(config.modelAccountRules),
    accountLabels: exportAccountLabels(config),
    pinnedModels: [...new Set(config.visibleModels)],
    hiddenModels: [...new Set(hiddenModels)],
    fallbackChains: cleanFallbackChains(config.fallbackChains),
    profiles: [],
    toolPriorityPatterns: [],
    toolExcludePatterns: [],
    budgetGuardrails: {},
    showSidebarQuota: config.showSidebarQuota,
    defaultTransport: config.transport,
  }
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

export function parsePortableConfig(raw: unknown, config: ResolvedConfig): PortableImportResult {
  if (!isObject(raw)) throw new PortableConfigError('import document must be a JSON object')
  try {
    if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > MAX_IMPORT_BYTES) {
      throw new PortableConfigError('import document is too large')
    }
  } catch (error) {
    if (error instanceof PortableConfigError) throw error
    throw new PortableConfigError('import document is not serializable')
  }
  assertSafeKeys(raw)
  const urls = new Map<string, string>()
  collectUrls(raw, urls)
  if (raw.schemaVersion !== PORTABLE_SCHEMA_VERSION) {
    throw new PortableConfigError('unsupported schemaVersion; expected 1')
  }
  if ('exportedAt' in raw) {
    if (typeof raw.exportedAt !== 'string' || Number.isNaN(Date.parse(raw.exportedAt))) {
      throw new PortableConfigError('exportedAt must be an ISO date string')
    }
  }
  if ('pluginVersion' in raw) {
    if (typeof raw.pluginVersion !== 'string' || raw.pluginVersion.trim() === '') {
      throw new PortableConfigError('pluginVersion must be a non-empty string')
    }
  }
  const patch: Record<string, unknown> = {}
  const changes: PortableImportChange[] = []
  const warnings: string[] = []
  const add = (field: string, before: unknown, after: unknown): void => {
    if (!sameValue(before, after)) changes.push({ field, before, after })
  }

  if ('modelOverrides' in raw) {
    if (!isObject(raw.modelOverrides)) throw new PortableConfigError('modelOverrides must be an object')
    const overrides = cleanModelOverrides(raw.modelOverrides)
    patch.modelOverrides = overrides
    add('modelOverrides', config.modelOverrides, overrides)
  }

  if ('accountRules' in raw) {
    if (!Array.isArray(raw.accountRules)) throw new PortableConfigError('accountRules must be an array')
    const existing = new Set(['default', ...config.accounts.map((account, index) => accountLabel(account.label, index))])
    const matched: ModelAccountRule[] = []
    raw.accountRules.forEach((entry, index) => {
      if (!isObject(entry)) throw new PortableConfigError(`accountRules[${index}] must be an object`)
      const pattern = typeof entry.pattern === 'string' ? entry.pattern.trim() : ''
      const account = typeof entry.account === 'string' ? entry.account.trim() : ''
      if (pattern === '' || account === '') {
        throw new PortableConfigError(`accountRules[${index}] requires pattern and account`)
      }
      if (!existing.has(account)) {
        warnings.push(`account rule "${pattern}" references unknown account "${account}"; skipped`)
        return
      }
      matched.push({ pattern, account })
    })
    patch.modelAccountRules = matched
    add('modelAccountRules', config.modelAccountRules, matched)
  }

  if ('pinnedModels' in raw) {
    const pinned = cleanIdList(raw.pinnedModels, 'pinnedModels')
    if (pinned.length > 0) {
      patch.visibleModels = pinned
      patch.showAllModels = false
      add('visibleModels', config.visibleModels, pinned)
      add('showAllModels', config.showAllModels, false)
    }
  }

  if ('hiddenModels' in raw) {
    const hidden = cleanIdList(raw.hiddenModels, 'hiddenModels')
    if (hidden.length > 0) {
      const visibility: Record<string, boolean> = { ...config.modelVisibility }
      for (const id of hidden) visibility[id] = false
      patch.modelVisibility = visibility
      add('modelVisibility', config.modelVisibility, visibility)
    }
  }

  if ('fallbackChains' in raw) {
    if (!Array.isArray(raw.fallbackChains)) throw new PortableConfigError('fallbackChains must be an array')
    raw.fallbackChains.forEach((entry, index) => {
      if (!isObject(entry)) throw new PortableConfigError(`fallbackChains[${index}] must be an object`)
      if (typeof entry.pattern !== 'string' || entry.pattern.trim() === '') {
        throw new PortableConfigError(`fallbackChains[${index}].pattern is required`)
      }
      if (!Array.isArray(entry.fallbacks) || entry.fallbacks.some((item) => typeof item !== 'string')) {
        throw new PortableConfigError(`fallbackChains[${index}].fallbacks must be an array of strings`)
      }
      if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
        throw new PortableConfigError(`fallbackChains[${index}].enabled must be boolean`)
      }
    })
    const chains = cleanFallbackChains(raw.fallbackChains)
    patch.fallbackChains = chains
    add('fallbackChains', config.fallbackChains, chains)
  }

  if ('profiles' in raw) {
    if (!Array.isArray(raw.profiles)) throw new PortableConfigError('profiles must be an array')
    if (raw.profiles.length > 0) warnings.push('profiles are not supported by this version; ignored')
  }
  for (const field of ['toolPriorityPatterns', 'toolExcludePatterns'] as const) {
    if (!(field in raw)) continue
    const list = cleanStringList(raw[field], field)
    if (list.length > 0) warnings.push(`${field} are not supported by this version; ignored`)
  }
  if ('budgetGuardrails' in raw) {
    if (!isObject(raw.budgetGuardrails)) throw new PortableConfigError('budgetGuardrails must be an object')
    if (Object.keys(raw.budgetGuardrails).length > 0) {
      warnings.push('budgetGuardrails are not supported by this version; ignored')
    }
  }
  if ('accountLabels' in raw) {
    if (!Array.isArray(raw.accountLabels) || raw.accountLabels.some((item) => typeof item !== 'string')) {
      throw new PortableConfigError('accountLabels must be an array of strings')
    }
  }

  if ('showSidebarQuota' in raw) {
    if (typeof raw.showSidebarQuota !== 'boolean') throw new PortableConfigError('showSidebarQuota must be boolean')
    patch.showSidebarQuota = raw.showSidebarQuota
    add('showSidebarQuota', config.showSidebarQuota, raw.showSidebarQuota)
  }
  if ('defaultTransport' in raw) {
    if (typeof raw.defaultTransport !== 'string' || !TRANSPORTS.has(raw.defaultTransport as TransportId)) {
      throw new PortableConfigError('defaultTransport must be "native" or "openai-chat"')
    }
    const transport = raw.defaultTransport as TransportId
    patch.transport = transport
    add('transport', config.transport, transport)
  }

  for (const [field, value] of urls) {
    patch[field] = value
    const key = field as 'apiBase' | 'openAiBase' | 'usageUrl' | 'balanceUrl'
    add(field, config[key], value)
  }

  return { patch, changes, warnings }
}

export { MAX_IMPORT_BYTES }
