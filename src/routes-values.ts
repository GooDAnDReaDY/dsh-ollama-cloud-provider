import type {
  AccountKind,
  FallbackChain,
  ManualModel,
  ModelOverride,
  ModelPriceOverride,
  ResolvedBudgetGuardrails,
  TransportId,
} from './config.ts'
import {
  booleanRecord,
  fallbackChainList,
  manualModelList,
  modelOverrideRecord,
  numberRecord,
  priceRecord,
  resolveBudgetGuardrails,
  ruleList,
  transportRecord,
} from './config.ts'
import { checkEndpoint } from './endpoints.ts'
import { accountLabel } from './credentials.ts'

const CREDENTIAL_REF_PATTERN = /^OLLAMA_[A-Z0-9_]+$/

/** The plugin may read and write only its own credential namespace. */
export function normalizeCredentialRef(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const ref = value.trim()
  return CREDENTIAL_REF_PATTERN.test(ref) ? ref : undefined
}

export function isCredentialRef(value: unknown): value is string {
  return normalizeCredentialRef(value) !== undefined
}

export interface CleanAccount {
  label: string
  apiKeyEnv: string
  kind?: AccountKind
  apiBase?: string
  fallbackOnly?: boolean
}

export function cleanAccounts(value: unknown): CleanAccount[] {
  if (!Array.isArray(value)) return []
  const out: CleanAccount[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const label = typeof record.label === 'string' ? record.label.trim() : ''
    const apiKeyEnv = typeof record.apiKeyEnv === 'string' ? record.apiKeyEnv.trim() : ''
    const kind: AccountKind = record.kind === 'local' ? 'local' : 'cloud'
    let apiBase: string | undefined
    if (typeof record.apiBase === 'string' && record.apiBase.trim() !== '') {
      const checked = checkEndpoint('apiBase', record.apiBase)
      if (!checked.ok || checked.value === undefined) {
        throw new Error(checked.error ?? 'invalid apiBase')
      }
      apiBase = checked.value
    }
    if (kind === 'local' && apiBase === undefined) {
      throw new Error('local account requires apiBase')
    }
    if (label === '' && apiKeyEnv === '' && kind !== 'local') continue
    out.push({
      label: accountLabel(label, out.length),
      apiKeyEnv,
      ...(kind === 'local' || record.kind === 'cloud' ? { kind } : {}),
      ...(apiBase === undefined ? {} : { apiBase }),
      ...(record.fallbackOnly === true ? { fallbackOnly: true } : {}),
    })
  }
  return out
}

export function cleanBudgetGuardrails(value: unknown): ResolvedBudgetGuardrails {
  return resolveBudgetGuardrails(value)
}

export function cleanStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    : []
}

export function cleanModelAccountRules(value: unknown): Array<{ pattern: string; account: string }> {
  return ruleList(value)
}

export function cleanFallbackChains(value: unknown): FallbackChain[] {
  return fallbackChainList(value)
}

export function cleanManualModels(value: unknown): ManualModel[] {
  return manualModelList(value)
}

export function cleanModelOverrides(value: unknown): Record<string, ModelOverride> {
  return modelOverrideRecord(value)
}

export function cleanBooleanRecord(value: unknown): Record<string, boolean> {
  return booleanRecord(value)
}

export function cleanNumberRecord(value: unknown): Record<string, number> {
  return numberRecord(value)
}

export function cleanTransports(value: unknown): Record<string, TransportId> {
  return transportRecord(value)
}

export function cleanPrices(value: unknown): Record<string, ModelPriceOverride> {
  return priceRecord(value)
}
