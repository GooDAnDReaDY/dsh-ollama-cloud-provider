import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, ReactNode } from 'react'

import { quotaBars, windowRows, worstUsedPercent } from '../quota-model.ts'
import {
  clearKey,
  discoverModels,
  exportConfig,
  fetchDiagnostics,
  fetchServiceStatus,
  fetchState,
  importConfig,
  pingModel,
  probeAccounts,
  refreshModels,
  refreshState,
  resetCooldowns,
  saveConfig,
  saveKey,
  testConnection,
  type AccountProbeRow,
  type DiscoveryResult,
  type HostState,
  type ModelPingResult,
  type ModelRow,
  type PortableImportChange,
  type ServiceStatus,
  type TestResult,
  type TransportId,
} from './api.ts'
import { draftOf, draftPatch, mergeLoadedDraft, newAccountDraft, safeSame, type Draft } from './settings-draft.ts'
import { CONFIG_CHANGED_EVENT } from './events.ts'
import { creditsDetail, formatDate, formatTime } from './format.ts'
import { accountMark, Field } from './settings-widgets.tsx'
import { filterModels, groupModels, reorderIds, type ModelFilterKey } from './model-groups.ts'
import { ModelOverrideEditor } from './model-override-editor.tsx'
import { PluginUpdateCard } from './update-card.tsx'
import { UsageBars } from './usage-bars.tsx'

let manualRowSeq = 0

const MODEL_FILTERS: Array<{ key: ModelFilterKey; labelKey: string }> = [
  { key: 'all', labelKey: 'filterAll' },
  { key: 'pinned', labelKey: 'filterPinned' },
  { key: 'coding', labelKey: 'filterCoding' },
  { key: 'vision', labelKey: 'filterVision' },
  { key: 'thinking', labelKey: 'filterThinking' },
  { key: 'tools', labelKey: 'filterTools' },
  { key: '128k', labelKey: 'filter128k' },
  { key: 'hidden', labelKey: 'filterHidden' },
]

async function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text()
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(new Error('could not read file'))
    reader.readAsText(file)
  })
}

function nextManualUid(): string {
  manualRowSeq += 1
  return `manual-${Date.now().toString(36)}-${manualRowSeq}`
}

export function ModelEntry(props: {
  model: ModelRow
  visible: boolean
  transport: TransportId | ''
  onVisible: (visible: boolean) => void
  onTransport: (transport: TransportId | '') => void
  onDragStart?: () => void
  onDrop?: () => void
  onDragEnd?: () => void
  onEdit?: () => void
  onPing?: () => void
  pinging?: boolean
  pingResult?: ModelPingResult | null
  dragging?: boolean
  pinned?: boolean
  hidden?: boolean
  onPin?: (pinned: boolean) => void
  onHide?: (hidden: boolean) => void
  actionsDisabled?: boolean
  t: (key: string) => string
}): ReactNode {
  const {
    model,
    visible,
    transport,
    onVisible,
    onTransport,
    onDragStart,
    onDrop,
    onDragEnd,
    onEdit,
    onPing,
    pinging = false,
    pingResult = null,
    dragging,
    pinned = false,
    hidden = false,
    onPin,
    onHide,
    actionsDisabled = false,
    t,
  } = props
  return (
    <div
      className={`ocl-model${dragging === true ? ' ocl-dragging' : ''}`}
      draggable={onDragStart !== undefined}
      onDragStart={onDragStart}
      onDragOver={(event) => { if (onDrop !== undefined) event.preventDefault() }}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
    >
      <span className="ocl-drag-handle" title={t('dragOrder')} aria-hidden="true">⋮⋮</span>
      <input type="checkbox" checked={visible} aria-label={`${model.id} ${t('visibility')}`} onChange={(event) => onVisible(event.target.checked)} />
      <span className="ocl-model-name" title={`${model.name} · ${model.description}`}>
        {model.id}
        {model.free ? <span className="ocl-badge" title={t('legendFree')}> {t('free')}</span> : null}
        {!model.free && model.cost.priced
          ? <span className="ocl-badge" title={t('legendPrice')}> ${model.cost.input}/${model.cost.output}</span>
          : null}
        {!model.free && !model.cost.priced
          ? <span className="ocl-badge" title={t('legendUnknownPrice')}> {t('priceUnknown')}</span>
          : null}
        <span className="ocl-badge" title={t('legendContext')}>
          {' '}{Math.round(model.contextWindow / 1024)}K
        </span>
        {model.tools ? <span className="ocl-badge" title={t('legendTools')}> {t('tools')}</span> : null}
        {model.input.includes('image') ? <span className="ocl-badge"> {t('vision')}</span> : null}
        {model.reasoning.length > 0
          ? <span className="ocl-badge" title={model.reasoning.join(', ')}> {t('reasoning')}</span>
          : null}
        {model.available ? null : <span className="ocl-badge ocl-badge-warn"> {t('unavailable')}</span>}
        {model.local ? <span className="ocl-badge"> {t('local')}</span> : null}
        {pinned ? <span className="ocl-badge"> {t('pinned')}</span> : null}
        {hidden ? <span className="ocl-badge ocl-badge-warn"> {t('hidden')}</span> : null}
      </span>
      <div className="ocl-model-actions">
        {onPin === undefined ? null : (
          <button
            type="button"
            className="ocl-button"
            disabled={actionsDisabled}
            aria-label={`${model.id} ${pinned ? t('unpin') : t('pin')}`}
            onClick={() => onPin(!pinned)}
          >
            {pinned ? t('unpin') : t('pin')}
          </button>
        )}
        {onHide === undefined ? null : (
          <button
            type="button"
            className="ocl-button"
            disabled={actionsDisabled}
            aria-label={`${model.id} ${hidden ? t('show') : t('hide')}`}
            onClick={() => onHide(!hidden)}
          >
            {hidden ? t('show') : t('hide')}
          </button>
        )}
        <button type="button" className="ocl-button" disabled={pinging} onClick={onPing}>
          {pinging ? t('pingingModel') : t('pingModel')}
        </button>
        <button type="button" className="ocl-button" onClick={onEdit}>{t('edit')}</button>
        <select
          className="ocl-select"
          value={transport}
          aria-label={t('transport')}
          onChange={(event) => onTransport(event.target.value as TransportId | '')}
        >
          <option value="">{t('inherit')} ({model.transport})</option>
          <option value="native">native</option>
          <option value="openai-chat">openai-chat</option>
        </select>
      </div>
      {pingResult === null ? null : (
        <span className={`ocl-hint ocl-model-ping${pingResult.ok ? ' ocl-notice' : ' ocl-error'}`} role="status">
          {pingResult.ok
            ? `OK · ${pingResult.accountLabel} · ${pingResult.transport} · TTFT ${pingResult.ttftMs ?? 0}ms · ${pingResult.totalMs}ms`
            : `FAIL · HTTP ${pingResult.httpStatus} · ${pingResult.errorSummary ?? t('failed')}`}
        </span>
      )}
    </div>
  )
}

export function OllamaCloudSettingsPage(props: {
  t: (key: string) => string
  close?: () => void
}): ReactNode {
  const { t } = props
  const [state, setState] = useState<HostState | null>(null)
  const configWritable = state?.configWritable !== false
  const [draft, setDraft] = useState<Draft | null>(null)
  const [original, setOriginal] = useState<Draft | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [search, setSearch] = useState('')
  const [modelFilter, setModelFilter] = useState<ModelFilterKey>('all')
  const [dragId, setDragId] = useState<string | null>(null)
  const [editingModel, setEditingModel] = useState<string | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [keyDraft, setKeyDraft] = useState('')
  const [accountKeys, setAccountKeys] = useState<Record<string, string>>({})
  const [testModel, setTestModel] = useState('gpt-oss:120b')
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<TestResult | null>(null)
  const [service, setService] = useState<ServiceStatus | null>(null)
  const [serviceBusy, setServiceBusy] = useState(false)
  const [serviceError, setServiceError] = useState<string | null>(null)
  const [discoverBase, setDiscoverBase] = useState('')
  const [discoverKey, setDiscoverKey] = useState('')
  const [discoverResult, setDiscoverResult] = useState<DiscoveryResult | null>(null)
  const [discovering, setDiscovering] = useState(false)
  const [discoverError, setDiscoverError] = useState<string | null>(null)
  const [quotaOpenOverride, setQuotaOpenOverride] = useState<boolean | null>(null)
  const [discoverOpenOverride, setDiscoverOpenOverride] = useState<boolean | null>(null)
  const [probeRows, setProbeRows] = useState<AccountProbeRow[] | null>(null)
  const [probing, setProbing] = useState(false)
  const [probeError, setProbeError] = useState<string | null>(null)
  const [pingingModels, setPingingModels] = useState<Record<string, boolean>>({})
  const [pingResults, setPingResults] = useState<Record<string, ModelPingResult>>({})
  const [diagnosticsText, setDiagnosticsText] = useState<string | null>(null)
  const [diagnosticsNotice, setDiagnosticsNotice] = useState<string | null>(null)
  const [exportText, setExportText] = useState<string | null>(null)
  const [importChanges, setImportChanges] = useState<PortableImportChange[]>([])
  const [importWarnings, setImportWarnings] = useState<string[]>([])
  const [importPreviewDoc, setImportPreviewDoc] = useState<unknown>(null)
  const [importBusy, setImportBusy] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)
  const importInput = useRef<HTMLInputElement | null>(null)
  const draftRef = useRef<Draft | null>(null)
  const modelSaveQueue = useRef<Promise<void>>(Promise.resolve())
  draftRef.current = draft

  const load = useCallback(async (preserveDraft = false) => {
    setLoading(true)
    try {
      const next = await fetchState()
      setState(next)
      const draftNext = draftOf(next)
      setDraft((current) => mergeLoadedDraft(current, draftNext, preserveDraft))
      setOriginal((current) => mergeLoadedDraft(current, draftNext, preserveDraft))
      setError(null)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('failed'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => { void load() }, [load])

  const dirty = useMemo(
    () => draft !== null && original !== null && !safeSame(draft, original),
    [draft, original],
  )

  const update = useCallback((patch: Partial<Draft>) => {
    setDraft((current) => {
      if (current === null) return current
      const next = { ...current, ...patch }
      draftRef.current = next
      return next
    })
  }, [])

  const persistModelFlags = useCallback((next: { pinnedModels?: string[]; hiddenModels?: string[] }) => {
    const base = draftRef.current
    if (base === null) return
    const pinnedModels = next.pinnedModels ?? base.pinnedModels
    const hiddenModels = next.hiddenModels ?? base.hiddenModels
    const optimistic = { ...base, pinnedModels, hiddenModels }
    draftRef.current = optimistic
    setDraft((current) => current === null ? current : { ...current, pinnedModels, hiddenModels })
    modelSaveQueue.current = modelSaveQueue.current.then(async () => {
      try {
        await saveConfig({ pinnedModels, hiddenModels })
        const nextState = await fetchState()
        setState(nextState)
        setOriginal((current) => current === null ? current : { ...current, pinnedModels, hiddenModels })
        window.dispatchEvent(new Event(CONFIG_CHANGED_EVENT))
        setNotice(t('saved'))
        setError(null)
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : t('saveFailed'))
      }
    })
  }, [t])

  const togglePinModel = useCallback((id: string, pinned: boolean) => {
    const base = draftRef.current
    if (base === null) return
    const next = pinned
      ? [...base.pinnedModels.filter((entry) => entry !== id), id]
      : base.pinnedModels.filter((entry) => entry !== id)
    persistModelFlags({ pinnedModels: next })
  }, [persistModelFlags])

  const toggleHiddenModel = useCallback((id: string, hidden: boolean) => {
    const base = draftRef.current
    if (base === null) return
    const next = hidden
      ? [...base.hiddenModels.filter((entry) => entry !== id), id]
      : base.hiddenModels.filter((entry) => entry !== id)
    persistModelFlags({ hiddenModels: next })
  }, [persistModelFlags])

  const save = useCallback(async () => {
    if (draft === null) return
    const { patch, errors } = draftPatch(draft)
    const failed = Object.entries(errors)
    if (failed.length > 0) {
      setError(failed.map(([name, message]) => `${name}: ${message}`).join('; '))
      return
    }
    setSaving(true)
    try {
      await saveConfig(patch)
      window.dispatchEvent(new Event(CONFIG_CHANGED_EVENT))
      setNotice(t('saved'))
      setError(null)
      await load()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('saveFailed'))
    } finally {
      setSaving(false)
    }
  }, [draft, load, t])

  const refresh = useCallback(async () => {
    try {
      setState(await refreshState())
      setNotice(t('refreshed'))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('failed'))
    }
  }, [t])

  const handleResetCooldowns = useCallback(async () => {
    try {
      await resetCooldowns()
      setNotice(t('cooldownsReset'))
      await refresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('failed'))
    }
  }, [refresh, t])

  const handleProbeAccounts = useCallback(async () => {
    setProbing(true)
    setProbeError(null)
    try {
      const result = await probeAccounts()
      setProbeRows(result.results)
    } catch (caught) {
      setProbeError(caught instanceof Error ? caught.message : t('failed'))
    } finally {
      setProbing(false)
    }
  }, [t])

  const handleResetAccountCooldown = useCallback(async (accountId: string) => {
    try {
      await resetCooldowns(accountId)
      setProbeRows((current) => current === null
        ? current
        : current.map((row) => row.accountId === accountId
          ? { ...row, cooldownUntil: 0, cooldownReason: '' }
          : row))
      setNotice(t('cooldownsReset'))
      await refresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('failed'))
    }
  }, [refresh, t])

  const handlePingModel = useCallback(async (modelId: string) => {
    setPingingModels((current) => ({ ...current, [modelId]: true }))
    try {
      const result = await pingModel(modelId)
      setPingResults((current) => ({ ...current, [modelId]: result }))
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : t('failed')
      setPingResults((current) => ({
        ...current,
        [modelId]: {
          ok: false,
          modelId,
          accountLabel: '',
          transport: 'native',
          ttftMs: null,
          totalMs: 0,
          httpStatus: 0,
          errorSummary: message,
        },
      }))
    } finally {
      setPingingModels((current) => {
        const next = { ...current }
        delete next[modelId]
        return next
      })
    }
  }, [t])

  const handleExportConfig = useCallback(async () => {
    setImportError(null)
    try {
      const documentValue = await exportConfig()
      const text = JSON.stringify(documentValue, null, 2)
      setExportText(text)
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        try {
          const blob = new Blob([text], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const anchor = window.document.createElement('a')
          anchor.href = url
          anchor.download = 'dsh-ollama-config.json'
          anchor.click()
          URL.revokeObjectURL(url)
        } catch (downloadError) {
          setImportError(downloadError instanceof Error ? downloadError.message : t('exportFailed'))
          return
        }
      }
      setNotice(t('configExported'))
    } catch (caught) {
      setImportError(caught instanceof Error ? caught.message : t('exportFailed'))
    }
  }, [t])

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file === undefined) return
    if (file.size > 128 * 1024) {
      setImportError(t('importTooLarge'))
      return
    }
    setImportBusy(true)
    setImportError(null)
    setImportChanges([])
    setImportWarnings([])
    setImportPreviewDoc(null)
    try {
      const text = await readFileText(file)
      const parsed: unknown = JSON.parse(text)
      const result = await importConfig(parsed, true)
      setImportChanges(result.changes)
      setImportWarnings(result.warnings)
      setImportPreviewDoc(parsed)
    } catch (caught) {
      setImportError(caught instanceof Error ? caught.message : t('importFailed'))
    } finally {
      setImportBusy(false)
    }
  }

  const handleApplyImport = useCallback(async () => {
    if (importPreviewDoc === null) return
    setImportBusy(true)
    setImportError(null)
    try {
      const result = await importConfig(importPreviewDoc, false)
      setImportWarnings(result.warnings)
      setImportChanges([])
      setImportPreviewDoc(null)
      setNotice(t('configImported'))
      await load()
    } catch (caught) {
      setImportError(caught instanceof Error ? caught.message : t('importFailed'))
    } finally {
      setImportBusy(false)
    }
  }, [importPreviewDoc, load, t])

  const handleCopyDiagnostics = useCallback(async () => {
    setDiagnosticsNotice(null)
    try {
      const report = await fetchDiagnostics()
      const text = report.markdown !== '' ? report.markdown : JSON.stringify(report, null, 2)
      let copied = false
      try {
        if (typeof navigator !== 'undefined'
          && navigator.clipboard !== undefined
          && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text)
          copied = true
        }
      } catch (clipboardError) {
        copied = false
      }
      if (copied) {
        setDiagnosticsText(null)
        setDiagnosticsNotice(t('diagnosticsCopied'))
      } else {
        setDiagnosticsText(text)
        setDiagnosticsNotice(t('diagnosticsSelect'))
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('failed'))
    }
  }, [t])

  const reloadModels = useCallback(async () => {
    try {
      const next = await refreshModels()
      setState(next)
      setNotice(t('refreshed'))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('failed'))
    }
  }, [t])

  const loadService = useCallback(async () => {
    setServiceBusy(true)
    try {
      setService(await fetchServiceStatus())
      setServiceError(null)
    } catch (caught) {
      setServiceError(caught instanceof Error ? caught.message : t('failed'))
    } finally {
      setServiceBusy(false)
    }
  }, [t])

  useEffect(() => { void loadService() }, [loadService])

  const runDiscovery = async (): Promise<void> => {
    const base = discoverBase.trim() || draft?.apiBase || ''
    if (base === '' || discovering) return
    setDiscovering(true)
    setDiscoverError(null)
    try {
      const result = await discoverModels(base, discoverKey)
      setDiscoverResult(result)
      setDiscoverKey('')
    } catch (caught) {
      setDiscoverResult(null)
      setDiscoverError(caught instanceof Error ? caught.message : t('discoveryFailed'))
    } finally {
      setDiscovering(false)
    }
  }

  if (loading && state === null) return <p className="ocl-hint">{t('loading')}</p>
  if (state === null || draft === null) {
    return (
      <div className="ocl-page">
        <div className="ocl-error">{error ?? t('failed')}</div>
        <button type="button" className="ocl-button" onClick={() => { void load() }}>{t('refresh')}</button>
      </div>
    )
  }

  const report = state.usage?.report
  const bars = quotaBars(report)
  const rows = windowRows(report)
  const worst = worstUsedPercent(report)
  const warnQuotaPercent = Math.max(10, Math.min(99, Number(draft.budgetWarnQuotaPercent) || 80))
  const quotaOpen = quotaOpenOverride ?? worst >= warnQuotaPercent
  const discoverOpen = discoverOpenOverride ?? discoverError !== null
  const activeAccount = state.accounts.find((account) => account.active)
  const filtered = filterModels(state.models, {
    search,
    filter: modelFilter,
    pinned: draft.pinnedModels,
    hidden: draft.hiddenModels,
  })
  const groups = groupModels(filtered, t('contextGroup'))
  const modelIds = state.models.map((model) => model.id)
  const hiddenCount = state.models.filter((model) => draft.hiddenModels.includes(model.id)).length
  const budgetWarnings = state.budget?.warnings ?? []

  const moveModel = (from: string, to: string): void => {
    if (from === to) return
    update({ modelOrder: reorderIds(draft.modelOrder, modelIds, from, to) })
  }

  const toggleGroup = (key: string): void => {
    setCollapsedGroups((current) => ({ ...current, [key]: current[key] !== true }))
  }

  const addManualModel = (): void => {
    update({
      manualModels: [...draft.manualModels, {
        uid: nextManualUid(),
        id: '',
        enabled: true,
        name: '',
        contextWindow: '',
        maxTokens: '',
        image: false,
        thinking: false,
        reasoningEfforts: '',
        defaultReasoning: '',
        tools: true,
      }],
    })
  }

  const updateManual = (index: number, patch: Partial<Draft['manualModels'][number]>): void => {
    update({
      manualModels: draft.manualModels.map((model, position) =>
        position === index ? { ...model, ...patch } : model),
    })
  }

  const removeManual = (index: number): void => {
    update({ manualModels: draft.manualModels.filter((_model, position) => position !== index) })
  }

  const toggleModel = (id: string, visible: boolean): void => {
    const current = new Set(draft.visibleModels)
    const nextVisibility = { ...draft.modelVisibility }
    if (visible) current.add(id)
    else current.delete(id)
    delete nextVisibility[id]
    update({ visibleModels: [...current], showAll: false, modelVisibility: nextVisibility })
  }

  return (
    <div className="ocl-page">
      <div className="ocl-head">
        <h2 className="ocl-title">{t('title')}</h2>
        <p className="ocl-hint">{t('intro')}</p>
      </div>

      {error === null ? null : <div className="ocl-error">{error}</div>}
      {notice === null ? null : <div className="ocl-notice">{notice}</div>}
      {budgetWarnings.length === 0 ? null : <div className="ocl-notice">{budgetWarnings[budgetWarnings.length - 1]}</div>}

      <details className="ocl-card" open>
        <summary className="ocl-card-title">
          {t('key')}
          <span className={`ocl-badge ${state.key.configured ? 'ocl-badge-ok' : 'ocl-badge-warn'}`}>
            {state.key.configured ? t('keyConfigured') : t('keyMissing')}
          </span>
          {state.key.source === undefined ? null : <span className="ocl-badge">{state.key.source}</span>}
          {accountMark(activeAccount, t) === undefined
            ? null
            : <span className="ocl-badge ocl-badge-bad">{accountMark(activeAccount, t)}</span>}
        </summary>
        <p className="ocl-hint">{t('keyHint')}</p>
        {bars.length === 0
          ? <p className="ocl-hint">{t('usageError')}: {state.usage?.error ?? t('noUsage')}</p>
          : <UsageBars bars={bars} t={t} />}
        <div className="ocl-row">
          <input
            className="ocl-input"
            type="password"
            placeholder={t('pasteKey')}
            aria-label={t('pasteKey')}
            value={keyDraft}
            onChange={(event) => setKeyDraft(event.target.value)}
          />
          <button
            type="button"
            className="ocl-button ocl-button-primary"
            disabled={keyDraft.trim() === ''}
            onClick={() => {
              void saveKey(draft.apiKeyEnv || 'OLLAMA_API_KEY', keyDraft.trim())
                .then(() => { setKeyDraft(''); setNotice(t('saved')); return load(true) })
                .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : t('failed')))
            }}
          >
            {t('saveKey')}
          </button>
          <button
            type="button"
            className="ocl-button ocl-button-danger"
            onClick={() => {
              void clearKey(draft.apiKeyEnv || 'OLLAMA_API_KEY')
                .then(() => { setNotice(t('saved')); return load(true) })
                .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : t('failed')))
            }}
          >
            {t('clearKey')}
          </button>
        </div>
        <div className="ocl-row">
          <select
            className="ocl-select"
            value={testModel}
            aria-label={t('model')}
            onChange={(event) => setTestModel(event.target.value)}
          >
            {state.models.map((model) => (
              <option key={model.id} value={model.id}>{model.id}</option>
            ))}
          </select>
          <button
            type="button"
            className="ocl-button"
            disabled={testing}
            onClick={() => {
              setTesting(true)
              setTestResult(null)
              void testConnection(testModel)
                .then(setTestResult)
                .catch((caught: unknown) => {
                  setTestResult({
                    ok: false,
                    model: testModel,
                    provider: 'ollama-cloud',
                    latencyMs: 0,
                    error: caught instanceof Error ? caught.message : t('failed'),
                  })
                })
                .finally(() => setTesting(false))
            }}
          >
            {testing ? t('testing') : t('testConnection')}
          </button>
          {testResult === null ? null : testResult.ok
            ? <span className="ocl-notice">{t('testOk').replace('{ms}', String(testResult.latencyMs))}</span>
            : <span className="ocl-error">{t('testFailed')}: {testResult.error}</span>}
        </div>
      </details>

      <details className="ocl-card">
        <summary className="ocl-card-title">{t('serviceStatus')}</summary>
        <div className="ocl-row ocl-statusRow">
          <span className={`ocl-statusDot${service?.ok === true ? ' ocl-statusDotOk' : service === null ? '' : ' ocl-statusDotBad'}`} />
          <span>
            {service === null
              ? (serviceBusy ? t('checkingService') : t('serviceUnknown'))
              : service.ok ? t('serviceOnline') : t('serviceOffline')}
          </span>
          {service === null
            ? null
            : <span className="ocl-hint">{service.latencyMs} ms · {formatTime(service.checkedAt)}</span>}
          <button type="button" className="ocl-button" disabled={serviceBusy} onClick={() => { void loadService() }}>
            {serviceBusy ? t('checkingService') : t('refreshStatus')}
          </button>
        </div>
        {serviceError === null && service?.error === undefined
          ? null
          : <p className="ocl-hint">{serviceError ?? service?.error}</p>}
        <p className="ocl-hint">{t('serviceStatusHint')}</p>
      </details>

      <details className="ocl-card" open={quotaOpen} onToggle={(event) => setQuotaOpenOverride(event.currentTarget.open)}>
        <summary className="ocl-card-title">
          {t('quota')}
          <span className="ocl-badge">{activeAccount?.label ?? t('noActiveAccount')}</span>
          <button
            type="button"
            className="ocl-button"
            onClick={(event) => { event.stopPropagation(); void refresh() }}
          >{t('refresh')}</button>
        </summary>
        {worst >= 95 ? <div className="ocl-error">{t('quotaExhausted')}</div> : null}
        {worst >= warnQuotaPercent && worst < 95
          ? (
              <div className="ocl-notice">
                {warnQuotaPercent === 80
                  ? t('quotaWarning')
                  : t('quotaWarningAt').replace('{percent}', String(warnQuotaPercent))}
              </div>
            )
          : null}
        <UsageBars bars={bars} t={t} />
        {rows.length === 0 ? null : (
          <div className="ocl-table-scroll">
            <table className="ocl-table">
              <thead>
                <tr>
                  <th>{t('window')}</th>
                  <th>{t('requests')}</th>
                  <th>{t('spend')}</th>
                  <th>{t('tokens')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.key}>
                    <td>{t(row.labelKey)}</td>
                    <td>{row.totals.requests}</td>
                    <td>${row.totals.usd.toFixed(3)}</td>
                    <td>{row.totals.inputTokens + row.totals.outputTokens}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="ocl-hint">{t('quotaHint')}</p>
        <p className="ocl-hint">{t('budgetGuardrailsHint')}</p>
        <div className="ocl-grid">
          <Field label={t('warnQuotaPercent')} type="number" value={draft.budgetWarnQuotaPercent} onChange={(value) => update({ budgetWarnQuotaPercent: value })} />
          <Field label={t('dailyTokenLimit')} type="number" value={draft.budgetDailyTokenLimit} onChange={(value) => update({ budgetDailyTokenLimit: value })} />
          <Field label={t('dailySpendUsdLimit')} type="number" value={draft.budgetDailySpendUsdLimit} onChange={(value) => update({ budgetDailySpendUsdLimit: value })} />
          <Field label={t('sessionTokenLimit')} type="number" value={draft.budgetSessionTokenLimit} onChange={(value) => update({ budgetSessionTokenLimit: value })} />
          <label className="ocl-field">
            <span className="ocl-label">{t('hardLimitAction')}</span>
            <select
              className="ocl-select"
              aria-label={t('hardLimitAction')}
              value={draft.budgetHardLimitAction}
              onChange={(event) => update({ budgetHardLimitAction: event.target.value === 'block' ? 'block' : 'warn' })}
            >
              <option value="warn">{t('hardLimitWarn')}</option>
              <option value="block">{t('hardLimitBlock')}</option>
            </select>
          </label>
        </div>
        {state.budget === null || state.budget === undefined ? null : (
          <p className="ocl-hint">
            {t('budgetUsage')}: {Math.trunc(state.budget.dailyTokens)} {t('tokens')} · ${state.budget.dailySpendUsd.toFixed(2)} (estimated)
          </p>
        )}
      </details>

      <details className="ocl-card">
        <summary className="ocl-card-title">
          {t('accounts')}
          <span className="ocl-badge">{draft.accounts.length} {t('accountCount')}</span>
        </summary>
        <p className="ocl-hint">{t('accountsHint')}</p>
        {draft.accounts.map((account, index) => {
          const known = state.accounts.find((entry) => entry.label === account.label)
          const rowLabel = known?.label ?? (account.label.trim() === '' ? `account-${index + 2}` : account.label.trim())
          const probe = probeRows?.find((row) => row.accountId === rowLabel)
          const mark = accountMark(known, t)
          return (
            <div className="ocl-account-block" key={account.uid}>
              <div className="ocl-account">
                <input
                  className="ocl-input"
                  placeholder={t('accountLabel')}
                  aria-label={t('accountLabel')}
                  value={account.label}
                  onChange={(event) => {
                    const accounts = draft.accounts.map((entry, position) =>
                      position === index ? { ...entry, label: event.target.value } : entry)
                    update({ accounts })
                  }}
                />
                <input
                  className="ocl-input"
                  placeholder={t('accountRef')}
                  aria-label={t('accountRef')}
                  value={account.apiKeyEnv}
                  onChange={(event) => {
                    const accounts = draft.accounts.map((entry, position) =>
                      position === index ? { ...entry, apiKeyEnv: event.target.value } : entry)
                    update({ accounts })
                  }}
                />
                <span className={`ocl-badge ${known?.configured === true ? 'ocl-badge-ok' : 'ocl-badge-warn'}`}>
                  {known?.configured === true ? t('keyConfigured') : t('keyMissing')}
                </span>
                {mark === undefined ? null : <span className="ocl-badge ocl-badge-bad">{mark}</span>}
                {known?.healthScore === undefined || known?.healthScore === null
                  ? null
                  : <span className="ocl-badge">{t('healthScore')}: {Math.round(known.healthScore)}</span>}
                {probe === undefined ? null : (
                  <>
                    <span className={`ocl-badge ${probe.ok ? 'ocl-badge-ok' : 'ocl-badge-bad'}`}>
                      {probe.ok ? t('probeOk') : t('probeFailed')}
                    </span>
                    <span className="ocl-badge">{probe.latencyMs} ms</span>
                    {probe.cooldownUntil > 0
                      ? <span className="ocl-badge ocl-badge-warn">{t('probeCooldown')}: {probe.cooldownReason}</span>
                      : null}
                  </>
                )}
              </div>
              <div className="ocl-row">
                <select
                  className="ocl-select"
                  aria-label={`${rowLabel} ${t('accountKind')}`}
                  value={account.kind}
                  onChange={(event) => {
                    const kind = event.target.value === 'local' ? 'local' as const : 'cloud' as const
                    const accounts = draft.accounts.map((entry, position) =>
                      position === index ? { ...entry, kind } : entry)
                    update({ accounts })
                  }}
                >
                  <option value="cloud">{t('accountKindCloud')}</option>
                  <option value="local">{t('accountKindLocal')}</option>
                </select>
                {account.kind === 'local' ? (
                  <>
                    <input
                      className="ocl-input"
                      placeholder="http://127.0.0.1:11434"
                      aria-label={`${rowLabel} ${t('accountApiBase')}`}
                      value={account.apiBase}
                      onChange={(event) => {
                        const accounts = draft.accounts.map((entry, position) =>
                          position === index ? { ...entry, apiBase: event.target.value } : entry)
                        update({ accounts })
                      }}
                    />
                    <label className="ocl-row">
                      <input
                        type="checkbox"
                        checked={account.fallbackOnly}
                        onChange={(event) => {
                          const accounts = draft.accounts.map((entry, position) =>
                            position === index ? { ...entry, fallbackOnly: event.target.checked } : entry)
                          update({ accounts })
                        }}
                      />
                      <span>{t('accountFallbackOnly')}</span>
                    </label>
                  </>
                ) : null}
              </div>
              {known?.usage?.report === undefined
                ? <p className="ocl-hint">{t('noUsage')}</p>
                : (
                  <div className="ocl-accountUsage">
                    {quotaBars(known.usage.report).map((bar) => (
                      <span className="ocl-badge" key={bar.key} title={bar.detailValues === undefined ? t(bar.labelKey ?? 'quotaWindow') : creditsDetail(bar.detailValues, t)}>
                        {bar.detailValues === undefined
                          ? t(bar.labelKey ?? 'quotaWindow')
                          : creditsDetail(bar.detailValues, t)}
                        {bar.resetsAt === undefined
                          ? ''
                          : ` · ${t('until')} ${formatDate(bar.resetsAt)}`}
                      </span>
                    ))}
                    <span className="ocl-hint">{formatTime(known.usage.checkedAt)}</span>
                  </div>
                )}
              {known?.usage?.report?.windows.d7 === undefined ? null : (
                <div className="ocl-row">
                  <span className="ocl-badge">
                    {t('spend7d')}: ${known.usage.report.windows.d7.usd.toFixed(3)}
                  </span>
                </div>
              )}
              <div className="ocl-row">
                <input
                  className="ocl-input"
                  type="password"
                  placeholder={t('pasteKey')}
                  aria-label={`${t('pasteKey')} (${account.label})`}
                  value={accountKeys[account.uid] ?? ''}
                  onChange={(event) => {
                    setAccountKeys((current) => ({ ...current, [account.uid]: event.target.value }))
                  }}
                />
                <button
                  type="button"
                  className="ocl-button ocl-button-primary"
                  disabled={(accountKeys[account.uid] ?? '').trim() === ''}
                  onClick={() => {
                    const ref = account.apiKeyEnv.trim()
                    if (ref === '') return
                    void saveKey(ref, (accountKeys[account.uid] ?? '').trim())
                      .then(() => {
                        setAccountKeys((current) => ({ ...current, [account.uid]: '' }))
                        setNotice(t('saved'))
                        return load(true)
                      })
                      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : t('failed')))
                  }}
                >
                  {t('saveKey')}
                </button>
                <button
                  type="button"
                  className="ocl-button"
                  onClick={() => update({ activeAccount: account.label })}
                >
                  {t('pinAccount')}
                </button>
                <button
                  type="button"
                  className="ocl-button ocl-button-danger"
                  onClick={() => {
                    setAccountKeys((current) => {
                      const next = { ...current }
                      delete next[account.uid]
                      return next
                    })
                    update({ accounts: draft.accounts.filter((_, position) => position !== index) })
                  }}
                >
                  {t('removeAccount')}
                </button>
                <button
                  type="button"
                  className="ocl-button"
                  aria-label={`${t('probeReset')}: ${rowLabel}`}
                  onClick={() => { void handleResetAccountCooldown(rowLabel) }}
                >
                  {t('probeReset')}
                </button>
              </div>
            </div>
          )
        })}
        <p className="ocl-hint">{t('probeHint')}</p>
        {probeError === null ? null : <p className="ocl-error">{probeError}</p>}
        {probeRows === null ? null : (
          <div className="ocl-probeResults">
            <div className="ocl-row">
              <span className="ocl-label">{t('probeTitle')}</span>
            </div>
            {probeRows.length === 0
              ? <p className="ocl-hint">{t('probeEmpty')}</p>
              : probeRows.map((row) => (
                <div className="ocl-row" key={row.accountId} data-probe-account={row.accountId}>
                  <span className="ocl-model-name">{row.label}</span>
                  <span className={`ocl-badge ${row.ok ? 'ocl-badge-ok' : 'ocl-badge-bad'}`}>
                    {row.ok ? t('probeOk') : t('probeFailed')}
                  </span>
                  {row.httpStatus === null ? null : <span className="ocl-badge">HTTP {row.httpStatus}</span>}
                  <span className="ocl-badge">{row.latencyMs} ms</span>
                  {row.cooldownUntil > 0
                    ? <span className="ocl-badge ocl-badge-warn">{t('probeCooldown')}: {row.cooldownReason}</span>
                    : null}
                  {row.modelScopedCooldownsCount > 0
                    ? <span className="ocl-badge">{row.modelScopedCooldownsCount} {t('probeModels')}</span>
                    : null}
                  {row.errorSummary === '' ? null : <span className="ocl-hint">{row.errorSummary}</span>}
                  <button
                    type="button"
                    className="ocl-button"
                    aria-label={`${t('probeReset')}: ${row.label}`}
                    onClick={() => { void handleResetAccountCooldown(row.accountId) }}
                  >
                    {t('probeReset')}
                  </button>
                </div>
              ))}
          </div>
        )}
        <div className="ocl-row">
          <button
            type="button"
            className="ocl-button"
            onClick={() => {
              update({
                accounts: [...draft.accounts, newAccountDraft(
                  `account-${draft.accounts.length + 2}`,
                  `OLLAMA_API_KEY_${draft.accounts.length + 2}`,
                )],
              })
            }}
          >
            {t('addAccount')}
          </button>
          <button
            type="button"
            className="ocl-button"
            disabled={probing}
            onClick={() => { void handleProbeAccounts() }}
          >
            {probing ? t('probing') : t('checkAllAccounts')}
          </button>
          <button type="button" className="ocl-button" onClick={() => { void handleResetCooldowns() }}>
            {t('resetCooldowns')}
          </button>
          <span className="ocl-badge">{t('activeAccount')}: {draft.activeAccount === '' ? t('auto') : draft.activeAccount}</span>
          <button type="button" className="ocl-button" onClick={() => update({ activeAccount: '' })}>
            {t('auto')}
          </button>
        </div>
      </details>

      <details className="ocl-card">
        <summary className="ocl-card-title">{t('modelAccountRules')}</summary>
        <p className="ocl-hint">{t('modelAccountRulesHint')}</p>
        {draft.modelAccountRules.map((rule, index) => (
          <div className="ocl-row" key={index}>
            <input
              className="ocl-input"
              placeholder={t('rulePattern')}
              aria-label={t('rulePattern')}
              value={rule.pattern}
              onChange={(event) => {
                const rules = draft.modelAccountRules.map((entry, position) =>
                  position === index ? { ...entry, pattern: event.target.value } : entry)
                update({ modelAccountRules: rules })
              }}
            />
            <input
              className="ocl-input"
              placeholder={t('ruleAccount')}
              aria-label={t('ruleAccount')}
              value={rule.account}
              onChange={(event) => {
                const rules = draft.modelAccountRules.map((entry, position) =>
                  position === index ? { ...entry, account: event.target.value } : entry)
                update({ modelAccountRules: rules })
              }}
            />
            <button
              type="button"
              className="ocl-button ocl-button-danger"
              onClick={() => {
                update({ modelAccountRules: draft.modelAccountRules.filter((_, position) => position !== index) })
              }}
            >
              {t('removeRule')}
            </button>
          </div>
        ))}
        <button
          type="button"
          className="ocl-button"
          onClick={() => update({ modelAccountRules: [...draft.modelAccountRules, { pattern: '', account: '' }] })}
        >
          {t('addRule')}
        </button>
      </details>

      <details className="ocl-card">
        <summary className="ocl-card-title">{t('routing')}</summary>
        <p className="ocl-hint">{t('routingHint')}</p>
        <label className="ocl-row">
          <input
            type="checkbox"
            checked={draft.stickySession}
            onChange={(event) => update({ stickySession: event.target.checked })}
          />
          <span>{t('stickySession')}</span>
        </label>
        <p className="ocl-hint">{t('stickySessionHint')}</p>
        <label className="ocl-field">
          <span className="ocl-label">{t('routingStrategy')}</span>
          <select
            className="ocl-select"
            aria-label={t('routingStrategy')}
            value={draft.routingStrategy}
            onChange={(event) => update({ routingStrategy: event.target.value === 'adaptive' ? 'adaptive' : 'ordered' })}
          >
            <option value="ordered">{t('routingStrategyOrdered')}</option>
            <option value="adaptive">{t('routingStrategyAdaptive')}</option>
          </select>
          <span className="ocl-hint">{t('routingStrategyHint')}</span>
        </label>
      </details>

      <details className="ocl-card">
        <summary className="ocl-card-title">{t('fallbackChains')}</summary>
        <p className="ocl-hint">{t('fallbackChainsHint')}</p>
        {draft.fallbackChains.map((chain, index) => (
          <div className="ocl-row" key={index}>
            <input
              className="ocl-input"
              placeholder={t('fallbackPattern')}
              aria-label={t('fallbackPattern')}
              value={chain.pattern}
              onChange={(event) => {
                const chains = draft.fallbackChains.map((entry, position) =>
                  position === index ? { ...entry, pattern: event.target.value } : entry)
                update({ fallbackChains: chains })
              }}
            />
            <input
              className="ocl-input"
              placeholder={t('fallbackModels')}
              aria-label={t('fallbackModels')}
              value={chain.fallbacks}
              onChange={(event) => {
                const chains = draft.fallbackChains.map((entry, position) =>
                  position === index ? { ...entry, fallbacks: event.target.value } : entry)
                update({ fallbackChains: chains })
              }}
            />
            <label className="ocl-row">
              <input
                type="checkbox"
                checked={chain.enabled}
                aria-label={`${t('enabled')} ${chain.pattern}`}
                onChange={(event) => {
                  const chains = draft.fallbackChains.map((entry, position) =>
                    position === index ? { ...entry, enabled: event.target.checked } : entry)
                  update({ fallbackChains: chains })
                }}
              />
              <span>{t('enabled')}</span>
            </label>
            <button
              type="button"
              className="ocl-button ocl-button-danger"
              onClick={() => {
                update({ fallbackChains: draft.fallbackChains.filter((_, position) => position !== index) })
              }}
            >
              {t('removeFallback')}
            </button>
          </div>
        ))}
        <button
          type="button"
          className="ocl-button"
          onClick={() => update({
            fallbackChains: [...draft.fallbackChains, { pattern: '', fallbacks: '', enabled: true }],
          })}
        >
          {t('addFallback')}
        </button>
      </details>

      <details className="ocl-card">
        <summary className="ocl-card-title">
          {t('models')}
          <span className="ocl-badge">{state.models.length} {t('modelCount')}</span>
          <span className="ocl-badge">{filtered.length}/{state.models.length}</span>
          <span className="ocl-badge">{t('hidden')}: {hiddenCount}</span>
          <button type="button" className="ocl-button" onClick={(event) => { event.stopPropagation(); void reloadModels() }}>
            {t('refresh')}
          </button>
          <button
            type="button"
            className="ocl-button"
            onClick={(event) => { event.stopPropagation(); update({ showAll: true, visibleModels: state.models.map((model) => model.id) }) }}
          >
            {t('showAll')}
          </button>
          <button
            type="button"
            className="ocl-button"
            onClick={(event) => { event.stopPropagation(); update({ showAll: false, visibleModels: [], modelVisibility: {} }) }}
          >
            {t('hideAll')}
          </button>
        </summary>
        <p className="ocl-hint">{t('modelsHint')}</p>
        {state.tools === null || state.tools === undefined || state.tools.toolsDroppedCount <= 0 ? null : (
          <details className="ocl-model-section">
            <summary className="ocl-row">
              <span className="ocl-badge ocl-badge-warn">
                {t('toolsBudgetBadge')
                  .replace('{sent}', String(state.tools.toolsSent))
                  .replace('{total}', String(state.tools.toolsTotal))
                  .replace('{dropped}', String(state.tools.toolsDroppedCount))}
              </span>
            </summary>
            <p className="ocl-hint">{state.tools.toolsDroppedSample.join(', ')}</p>
          </details>
        )}
        <label className="ocl-row">
          <input
            type="checkbox"
            checked={draft.filterModelsByPlan}
            onChange={(event) => update({ filterModelsByPlan: event.target.checked })}
          />
          <span>{t('filterModelsByPlan')}</span>
        </label>
        <p className="ocl-hint">{t('filterModelsByPlanHint')}</p>
        <div className="ocl-model-legend">
          <span><span className="ocl-badge">{t('free')}</span> {t('legendFree')}</span>
          <span><span className="ocl-badge">$in/$out</span> {t('legendPrice')}</span>
          <span><span className="ocl-badge">131K</span> {t('legendContext')}</span>
          <span><span className="ocl-badge">{t('tools')}</span> {t('legendTools')}</span>
          <span><span className="ocl-badge">{t('vision')}</span> {t('legendImage')}</span>
        </div>
        <input
          className="ocl-input"
          placeholder={t('modelSearch')}
          aria-label={t('modelSearch')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <div className="ocl-row ocl-filterChips">
          {MODEL_FILTERS.map((entry) => (
            <button
              key={entry.key}
              type="button"
              className={`ocl-button${modelFilter === entry.key ? ' ocl-button-primary' : ''}`}
              aria-pressed={modelFilter === entry.key}
              onClick={() => setModelFilter(entry.key)}
            >
              {t(entry.labelKey)}
            </button>
          ))}
        </div>
        <div className="ocl-grid">
          <Field label={t('toolPriorityPatterns')} hint={t('toolPriorityPatternsHint')} value={draft.toolPriorityPatterns} onChange={(value) => update({ toolPriorityPatterns: value })} />
          <Field label={t('toolExcludePatterns')} hint={t('toolExcludePatternsHint')} value={draft.toolExcludePatterns} onChange={(value) => update({ toolExcludePatterns: value })} />
          <Field label={t('webCacheTtlSec')} hint={t('webCacheTtlHint')} type="number" value={draft.webCacheTtlSec} onChange={(value) => update({ webCacheTtlSec: value })} />
        </div>
        <div className="ocl-models">
          {filtered.length === 0
            ? <p className="ocl-hint">{t('modelsEmpty')}</p>
            : groups.map((group) => (
                <div key={group.key} className="ocl-model-group">
                  <button
                    type="button"
                    className="ocl-model-group-head"
                    aria-expanded={collapsedGroups[group.key] !== true}
                    onClick={() => toggleGroup(group.key)}
                  >
                    <span className="ocl-group-title">
                      <span className={`ocl-chevron ${collapsedGroups[group.key] === true ? 'ocl-chevron-collapsed' : ''}`} aria-hidden="true">▾</span>
                      {group.label}
                    </span>
                    <span className="ocl-badge">{group.models.length}</span>
                  </button>
                  {collapsedGroups[group.key] === true ? null : group.models.map((model) => (
                    <ModelEntry
                      key={model.id}
                      model={model}
                      visible={draft.modelVisibility[model.id] ?? (draft.showAll || draft.visibleModels.includes(model.id))}
                      transport={draft.modelTransports[model.id] ?? ''}
                      dragging={dragId === model.id}
                      onDragStart={() => setDragId(model.id)}
                      onDrop={() => {
                        if (dragId !== null) moveModel(dragId, model.id)
                        setDragId(null)
                      }}
                      onDragEnd={() => setDragId(null)}
                      onEdit={() => setEditingModel(model.id)}
                      onPing={() => { void handlePingModel(model.id) }}
                      pinging={pingingModels[model.id] === true}
                      pingResult={pingResults[model.id] ?? null}
                      pinned={draft.pinnedModels.includes(model.id)}
                      hidden={draft.hiddenModels.includes(model.id)}
                      actionsDisabled={!configWritable}
                      onPin={(pinned) => togglePinModel(model.id, pinned)}
                      onHide={(hidden) => toggleHiddenModel(model.id, hidden)}
                      onVisible={(visible) => toggleModel(model.id, visible)}
                      onTransport={(transport) => {
                        const next = { ...draft.modelTransports }
                        if (transport === '') delete next[model.id]
                        else next[model.id] = transport
                        update({ modelTransports: next })
                      }}
                      t={t}
                    />
                  ))}
                </div>
              ))}
        </div>
      </details>

      {editingModel !== null && state.models.some((model) => model.id === editingModel) && (
        <details className="ocl-card" open>
          <summary className="ocl-card-title">{t('editModel')}</summary>
          <ModelOverrideEditor
            model={state.models.find((model) => model.id === editingModel)!}
            draft={draft}
            t={t}
            update={update}
            close={() => setEditingModel(null)}
          />
        </details>
      )}

      <details className="ocl-card">
        <summary className="ocl-card-title">
          {t('manualModels')}
          <button type="button" className="ocl-button" onClick={(event) => { event.stopPropagation(); addManualModel() }}>{t('addManualModel')}</button>
        </summary>
        <p className="ocl-hint">{t('manualModelsHint')}</p>
        {draft.manualModels.map((model, index) => (
          <div className="ocl-model-section" key={model.uid}>
            <div className="ocl-grid">
              <Field label={t('modelId')} value={model.id} onChange={(value) => updateManual(index, { id: value })} />
              <Field label={t('modelName')} value={model.name} onChange={(value) => updateManual(index, { name: value })} />
              <Field label={t('contextWindow')} type="number" value={model.contextWindow} onChange={(value) => updateManual(index, { contextWindow: value })} />
              <Field label={t('maxTokens')} type="number" value={model.maxTokens} onChange={(value) => updateManual(index, { maxTokens: value })} />
              <Field label={t('reasoningEfforts')} hint={t('manualEffortsHint')} value={model.reasoningEfforts} onChange={(value) => updateManual(index, { reasoningEfforts: value })} />
              <Field label={t('defaultReasoning')} value={model.defaultReasoning} onChange={(value) => updateManual(index, { defaultReasoning: value })} />
            </div>
            <label className="ocl-row"><input type="checkbox" checked={model.enabled} onChange={(event) => updateManual(index, { enabled: event.target.checked })} /><span>{t('enabled')}</span></label>
            <label className="ocl-row"><input type="checkbox" checked={model.image} onChange={(event) => updateManual(index, { image: event.target.checked })} /><span>{t('vision')}</span></label>
            <label className="ocl-row"><input type="checkbox" checked={model.thinking} onChange={(event) => updateManual(index, { thinking: event.target.checked })} /><span>{t('reasoning')}</span></label>
            <label className="ocl-row"><input type="checkbox" checked={model.tools} onChange={(event) => updateManual(index, { tools: event.target.checked })} /><span>{t('tools')}</span></label>
            <button type="button" className="ocl-button ocl-button-danger" onClick={() => removeManual(index)}>{t('removeManualModel')}</button>
          </div>
        ))}
      </details>

      <details className="ocl-card">
        <summary className="ocl-card-title">{t('generation')}</summary>
        <p className="ocl-hint">{t('generationHint')}</p>
        <div className="ocl-grid">
          <Field label={t('temperature')} type="number" value={draft.temperature} onChange={(value) => update({ temperature: value })} />
          <Field label={t('topK')} type="number" value={draft.topK} onChange={(value) => update({ topK: value })} />
          <Field label={t('topP')} type="number" value={draft.topP} onChange={(value) => update({ topP: value })} />
          <Field label={t('minP')} type="number" value={draft.minP} onChange={(value) => update({ minP: value })} />
          <Field label={t('seed')} type="number" value={draft.seed} onChange={(value) => update({ seed: value })} />
          <Field label={t('repeatPenalty')} type="number" value={draft.repeatPenalty} onChange={(value) => update({ repeatPenalty: value })} />
          <Field label={t('repeatLastN')} type="number" value={draft.repeatLastN} onChange={(value) => update({ repeatLastN: value })} />
          <Field label={t('numCtx')} type="number" value={draft.numCtx} onChange={(value) => update({ numCtx: value })} />
          <Field label={t('keepAlive')} hint={t('keepAliveHint')} value={draft.keepAlive} onChange={(value) => update({ keepAlive: value })} />
          <Field label={t('stop')} hint={t('stopHint')} value={draft.stop} onChange={(value) => update({ stop: value })} />
        </div>
        <label className="ocl-row">
          <input
            type="checkbox"
            checked={draft.autoRefresh}
            onChange={(event) => update({ autoRefresh: event.target.checked })}
          />
          <span>{t('autoRefresh')}</span>
        </label>
        <Field label={t('refreshMinutes')} type="number" value={draft.refreshMinutes} onChange={(value) => update({ refreshMinutes: value })} />
        <p className="ocl-hint">{t('autoRefreshHint')}</p>
      </details>

      <details className="ocl-card">
        <summary className="ocl-card-title">{t('advanced')}</summary>
        <div className="ocl-grid">
          <Field label={t('apiKeyEnv')} hint={t('apiKeyEnvHint')} value={draft.apiKeyEnv} onChange={(value) => update({ apiKeyEnv: value })} />
          <Field label={t('apiBase')} value={draft.apiBase} onChange={(value) => update({ apiBase: value })} />
          <Field label={t('openAiBase')} value={draft.openAiBase} onChange={(value) => update({ openAiBase: value })} />
          <Field label={t('usageUrl')} value={draft.usageUrl} onChange={(value) => update({ usageUrl: value })} />
          <Field label={t('balanceUrl')} value={draft.balanceUrl} onChange={(value) => update({ balanceUrl: value })} />
          <label className="ocl-field">
            <span className="ocl-label">{t('transport')}</span>
            <select
              className="ocl-select"
              value={draft.transport}
              onChange={(event) => update({ transport: event.target.value as TransportId })}
            >
              <option value="native">native /api/chat</option>
              <option value="openai-chat">openai /v1/chat/completions</option>
            </select>
            <span className="ocl-hint">{t('transportHint')}</span>
          </label>
          <Field label={t('requestTimeoutMs')} type="number" value={draft.requestTimeoutMs} onChange={(value) => update({ requestTimeoutMs: value })} />
          <Field label={t('streamIdleTimeoutMs')} type="number" value={draft.streamIdleTimeoutMs} onChange={(value) => update({ streamIdleTimeoutMs: value })} />
          <Field label={t('attemptTimeoutMs')} hint={t('attemptTimeoutHint')} type="number" value={draft.attemptTimeoutMs} onChange={(value) => update({ attemptTimeoutMs: value })} />
          <Field label={t('retryMaxRetries')} type="number" value={draft.retryMaxRetries} onChange={(value) => update({ retryMaxRetries: value })} />
          <Field label={t('retryBaseDelayMs')} type="number" value={draft.retryBaseDelayMs} onChange={(value) => update({ retryBaseDelayMs: value })} />
          <Field label={t('retryMaxDelayMs')} type="number" value={draft.retryMaxDelayMs} onChange={(value) => update({ retryMaxDelayMs: value })} />
          <Field label={t('retryJitter')} type="number" value={draft.retryJitter} onChange={(value) => update({ retryJitter: value })} />
          <Field label={t('maxOutputTokens')} type="number" value={draft.maxOutputTokens} onChange={(value) => update({ maxOutputTokens: value })} />
          <Field label={t('contextWindow')} type="number" value={draft.contextWindow} onChange={(value) => update({ contextWindow: value })} />
          <Field label={t('planLabel')} hint={t('planLabelHint')} value={draft.planLabel} onChange={(value) => update({ planLabel: value })} />
        </div>
      </details>

      <details className="ocl-card">
        <summary className="ocl-card-title">{t('resilience')}</summary>
        <p className="ocl-hint">{t('resilienceHint')}</p>
        <div className="ocl-grid">
          <Field label={t('firstChunkTimeoutMs')} type="number" value={draft.firstChunkTimeoutMs} onChange={(value) => update({ firstChunkTimeoutMs: value })} />
          <Field label={t('idleChunkTimeoutMs')} type="number" value={draft.idleChunkTimeoutMs} onChange={(value) => update({ idleChunkTimeoutMs: value })} />
          <Field label={t('maxAttemptTimeoutMs')} type="number" value={draft.maxAttemptTimeoutMs} onChange={(value) => update({ maxAttemptTimeoutMs: value })} />
          <Field label={t('maxConcurrentPerAccount')} type="number" value={draft.maxConcurrentPerAccount} onChange={(value) => update({ maxConcurrentPerAccount: value })} />
          <Field label={t('queueTimeoutMs')} type="number" value={draft.queueTimeoutMs} onChange={(value) => update({ queueTimeoutMs: value })} />
          <Field label={t('circuitBreakerFailureThreshold')} type="number" value={draft.circuitBreakerFailureThreshold} onChange={(value) => update({ circuitBreakerFailureThreshold: value })} />
          <Field label={t('circuitBreakerWindowMs')} type="number" value={draft.circuitBreakerWindowMs} onChange={(value) => update({ circuitBreakerWindowMs: value })} />
          <Field label={t('circuitBreakerOpenMs')} type="number" value={draft.circuitBreakerOpenMs} onChange={(value) => update({ circuitBreakerOpenMs: value })} />
        </div>
        <label className="ocl-row">
          <input
            type="checkbox"
            checked={draft.circuitBreakerEnabled}
            onChange={(event) => update({ circuitBreakerEnabled: event.target.checked })}
          />
          <span>{t('circuitBreakerEnabled')}</span>
        </label>
        <label className="ocl-row">
          <input
            type="checkbox"
            checked={draft.autoTransportFallback}
            onChange={(event) => update({ autoTransportFallback: event.target.checked })}
          />
          <span>{t('autoTransportFallback')}</span>
        </label>
        <p className="ocl-hint">{t('autoTransportFallbackHint')}</p>
      </details>

      <details className="ocl-card" open={discoverOpen} onToggle={(event) => setDiscoverOpenOverride(event.currentTarget.open)}>
        <summary className="ocl-card-title">{t('discover')}</summary>
        <p className="ocl-hint">{t('discoverHint')}</p>
        <label className="ocl-field">
          <span>{t('endpoint')}</span>
          <input
            className="ocl-input"
            value={discoverBase}
            placeholder={draft.apiBase}
            onChange={(event) => setDiscoverBase(event.target.value)}
          />
        </label>
        <label className="ocl-field">
          <span>{t('oneShotKey')}</span>
          <input
            className="ocl-input"
            type="password"
            autoComplete="off"
            value={discoverKey}
            placeholder={t('oneShotKeyPlaceholder')}
            onChange={(event) => setDiscoverKey(event.target.value)}
          />
        </label>
        <p className="ocl-hint">{t('oneShotKeyHint')}</p>
        <button type="button" className="ocl-button" disabled={discovering} onClick={() => { void runDiscovery() }}>
          {discovering ? t('discovering') : t('discoverAction')}
        </button>
        {discoverError !== null && <p className="ocl-error">{discoverError}</p>}
        {discoverResult !== null && (
          <div className="ocl-model-section">
            <div className="ocl-model-section-head">
              <span>{discoverResult.base} · {discoverResult.models.length} {t('modelCount')}</span>
            </div>
            <p className="ocl-hint">{t('currentOnly')}</p>
            <div className="ocl-models">
              {discoverResult.models.slice(0, 100).map((model) => (
                <div className="ocl-model" key={model}>
                  <span className="ocl-model-name">{model}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </details>

      <details className="ocl-card">
        <summary className="ocl-card-title">{t('sidebar')}</summary>
        <label className="ocl-row">
          <input
            type="checkbox"
            checked={draft.showSidebarQuota}
            onChange={(event) => update({ showSidebarQuota: event.target.checked })}
          />
          <span>{t('showSidebarQuota')}</span>
        </label>
        <p className="ocl-hint">{t('showSidebarQuotaHint')}</p>
      </details>

      <details className="ocl-card">
        <summary className="ocl-card-title">{t('portability')}</summary>
        <p className="ocl-hint">{t('portabilityHint')}</p>
        <div className="ocl-row">
          <button type="button" className="ocl-button" onClick={() => { void handleExportConfig() }}>
            {t('exportConfig')}
          </button>
          <button
            type="button"
            className="ocl-button"
            disabled={importBusy}
            onClick={() => importInput.current?.click()}
          >
            {t('importConfig')}
          </button>
          <input
            ref={importInput}
            type="file"
            accept="application/json,.json"
            aria-label={t('importConfig')}
            style={{ display: 'none' }}
            onChange={(event) => { void handleImportFile(event) }}
          />
        </div>
        {importError === null ? null : <p className="ocl-error" role="alert">{importError}</p>}
        {exportText === null ? null : (
          <textarea
            className="ocl-input"
            readOnly
            rows={4}
            aria-label={t('exportedConfig')}
            value={exportText}
          />
        )}
        {importChanges.length === 0 ? null : (
          <div className="ocl-model-section">
            <p className="ocl-hint">{t('importChanges')}</p>
            <ul>
              {importChanges.map((change) => (
                <li key={change.field}>{change.field}</li>
              ))}
            </ul>
          </div>
        )}
        {importWarnings.length === 0 ? null : (
          <div className="ocl-model-section">
            <p className="ocl-hint">{t('importWarnings')}</p>
            <ul>
              {importWarnings.map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </ul>
          </div>
        )}
        {importPreviewDoc === null ? null : (
          <button
            type="button"
            className="ocl-button ocl-button-primary"
            disabled={importBusy}
            onClick={() => { void handleApplyImport() }}
          >
            {t('importApply')}
          </button>
        )}
      </details>

      <details className="ocl-card">
        <summary className="ocl-card-title">{t('diagnostics')}</summary>
        <p className="ocl-hint">{t('diagnosticsHint')}</p>
        <div className="ocl-row">
          <button type="button" className="ocl-button" onClick={() => { void handleCopyDiagnostics() }}>
            {t('copyDiagnostics')}
          </button>
          {diagnosticsNotice === null ? null : <span className="ocl-hint" role="status">{diagnosticsNotice}</span>}
        </div>
        {diagnosticsText === null ? null : (
          <textarea
            className="ocl-input"
            readOnly
            rows={6}
            aria-label={t('diagnostics')}
            value={diagnosticsText}
          />
        )}
      </details>

      <PluginUpdateCard t={t} />

      {error === null ? null : <div className="ocl-error" role="alert">{error}</div>}

      <div className="ocl-row">
        <button type="button" className="ocl-button ocl-button-primary" disabled={!dirty || saving || !configWritable} onClick={() => { void save() }}>
          {saving ? t('saving') : t('save')}
        </button>
        {configWritable ? null : <span className="ocl-badge ocl-badge-warn">{t('settingsReadOnly')}</span>}
        {dirty ? <span className="ocl-badge ocl-badge-warn">{t('unsaved')}</span> : null}
        <button
          type="button"
          className="ocl-button"
          onClick={() => {
            if (original !== null) setDraft(original)
            setError(null)
            setNotice(null)
          }}
        >
          {t('discard')}
        </button>
        <button type="button" className="ocl-button" onClick={() => props.close?.()}>{t('close')}</button>
      </div>
    </div>
  )
}
