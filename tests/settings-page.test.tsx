import { win } from './happy-dom-setup.ts'
import assert from 'node:assert/strict'
import test from 'node:test'

import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

import type { HostState, UpdateStatus } from '../src/client/api.ts'
import { dictionaries } from '../src/client/locales.ts'
import { ModelOverrideEditor } from '../src/client/model-override-editor.tsx'
import { OllamaCloudSettingsPage } from '../src/client/settings-page.tsx'
import { draftOf } from '../src/client/settings-draft.ts'

const t = (key: string): string => (dictionaries.en as Record<string, string>)[key] ?? key

const updateStatus: UpdateStatus = {
  packageName: '@goodandready/dsh-ollama-cloud-provider',
  currentVersion: '0.1.44',
  latestVersion: '0.1.44',
  latestCheckFailed: false,
  updateAvailable: false,
  profileName: 'web',
  canAutoUpdate: true,
}

function totals(requests: number) {
  return { requests, usd: 0.1, inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 }
}

function sampleState(): HostState {
  const model = (id: string) => ({
    id, name: id, description: '', transport: 'native' as const, contextWindow: 131072, maxTokens: 32768,
    free: true, cost: { input: 0, output: 0, cacheRead: 0, free: true, priced: false }, available: true,
    input: ['text'], reasoning: [], defaultReasoning: null, tools: true, visible: true,
  })
  return {
    key: { configured: true, writable: true },
    config: {
      apiKeyEnv: 'OLLAMA_API_KEY', apiBase: 'https://ollama.com', openAiBase: 'https://ollama.com/v1',
      usageUrl: 'https://ollama.com/api/usage', balanceUrl: 'https://ollama.com/api/balance',
      transport: 'native', modelTransports: {}, requestTimeoutMs: 300000, streamIdleTimeoutMs: 300000,
      attemptTimeoutMs: 0, retryMaxRetries: 0, retryBaseDelayMs: 250, retryMaxDelayMs: 2000, retryJitter: 0.2,
      visibleModels: ['model-1', 'model-2'], showAllModels: false, modelVisibility: {}, filterModelsByPlan: true,
      contextWindow: null, contextWindowOverrides: {}, maxOutputTokens: null, temperature: null, topK: null,
      topP: null, minP: null, seed: null, repeatPenalty: null, repeatLastN: null, numCtx: null, keepAlive: '',
      stop: [], autoRefresh: true, refreshMinutes: 1440,
      accounts: [
        { label: 'Alpha', apiKeyEnv: 'OLLAMA_API_KEY_1' },
        { label: 'Beta', apiKeyEnv: 'OLLAMA_API_KEY_2' },
      ],
      modelAccountRules: [], stickySession: true, activeAccount: '', showSidebarQuota: false, planLabel: '',
      priceOverrides: {}, userAgent: 'test', modelOverrides: {}, manualModels: [], modelOrder: [],
    },
    accounts: [],
    models: [model('model-1'), model('model-2')],
    usage: {
      report: {
        kind: 'credits',
        credits: { includedRemaining: 10, includedAllowance: 100, purchased: 0 },
        windows: { d24: totals(1), d7: totals(2) },
        byModel: [],
        range: '7d',
      },
      checkedAt: 1,
    },
    routing: [],
    revision: 1,
    configWritable: true,
  } as HostState
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

async function renderPage(
  state: HostState = sampleState(),
  extra?: (url: string, init?: RequestInit) => Response | undefined,
) {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const custom = extra?.(url, init)
    if (custom !== undefined) return custom
    if (url.includes('/dsh-ollama/state')) return json(state)
    if (url.includes('/dsh-ollama/status')) {
      return json({ ok: true, status: 200, latencyMs: 4, checkedAt: new Date(0).toISOString() })
    }
    if (url.includes('/dsh-ollama/update')) return json(updateStatus)
    return json({ ok: true })
  }) as typeof fetch
  const div = win.document.createElement('div')
  win.document.body.appendChild(div)
  const root = createRoot(div as never)
  await act(async () => {
    root.render(<OllamaCloudSettingsPage t={t} />)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return {
    div: div as HTMLElement,
    root,
    restore: async () => {
      await act(async () => { root.unmount() })
      div.remove()
      globalThis.fetch = original
    },
  }
}

async function setInput(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')?.set
  await act(async () => {
    setter?.call(input, value)
    input.dispatchEvent(new win.Event('input', { bubbles: true }))
    input.dispatchEvent(new win.Event('change', { bubbles: true }))
  })
}

test('settings page renders localized quota labels and transport inherit', async () => {
  const page = await renderPage()
  try {
    const text = page.div.textContent ?? ''
    assert.match(text, /Last 24 hours/)
    assert.match(text, /Last 7 days/)
    const selects = Array.from(page.div.querySelectorAll('select'))
      .filter((select) => select.getAttribute('aria-label') === t('transport'))
    assert.ok(selects.length >= 1)
    const options = Array.from(selects[0]!.querySelectorAll('option')).map((option) => option.value)
    assert.deepEqual(options, ['', 'native', 'openai-chat'])
    assert.match(selects[0]!.textContent ?? '', /Inherit \(native\)/)
  } finally {
    await page.restore()
  }
})

test('settings page exposes budget guardrails, tool patterns, cache TTL, filters and pin action (#192, #195, #198)', async () => {
  const saved: Array<Record<string, unknown>> = []
  const page = await renderPage(sampleState(), (url, init) => {
    if (url.includes('/dsh-ollama/config') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as { patch?: Record<string, unknown> }
      saved.push(body.patch ?? {})
      return json({ ok: true })
    }
    return undefined
  })
  try {
    const text = page.div.textContent ?? ''
    for (const label of [
      'Quota warning threshold (%)',
      'Daily token limit',
      'Daily estimated spend limit (USD)',
      'Session token limit',
      'Hard limit action',
      'Tool priority patterns',
      'Tool exclude patterns',
      'Web cache TTL (sec)',
      'All', 'Pinned', 'Coding', 'Vision', 'Thinking', 'Tools', '128k+', 'Hidden',
    ]) {
      assert.ok(text.includes(label), `expected ${label} in settings page`)
    }
    assert.ok(typeof (dictionaries.zh as Record<string, string>).dailyTokenLimit === 'string')
    assert.ok(typeof (dictionaries.zh as Record<string, string>).filterVision === 'string')

    const pinButton = page.div.querySelector('button[aria-label="model-1 Pin"]') as HTMLButtonElement | null
    assert.ok(pinButton !== null)
    await act(async () => {
      pinButton.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    assert.ok(saved.some((patch) =>
      Array.isArray(patch.pinnedModels) && (patch.pinnedModels as string[]).includes('model-1')))
  } finally {
    await page.restore()
  }
})

test('rapid Pin and Hide clicks both persist without overwriting each other (#248)', async () => {
  const saved: Array<Record<string, unknown>> = []
  const page = await renderPage(sampleState(), (url, init) => {
    if (url.includes('/dsh-ollama/config') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as { patch?: Record<string, unknown> }
      saved.push(body.patch ?? {})
      return json({ ok: true })
    }
    return undefined
  })
  try {
    const pin = page.div.querySelector('button[aria-label="model-1 Pin"]') as HTMLButtonElement | null
    const hide = page.div.querySelector('button[aria-label="model-2 Hide"]') as HTMLButtonElement | null
    assert.ok(pin !== null)
    assert.ok(hide !== null)
    await act(async () => {
      pin.click()
      hide.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    assert.ok(saved.length >= 2)
    const last = saved[saved.length - 1]
    assert.deepEqual(last?.pinnedModels, ['model-1'])
    assert.deepEqual(last?.hiddenModels, ['model-2'])
  } finally {
    await page.restore()
  }
})

test('settings page exposes model ping, portability and diagnostics actions (#208, #202, #209)', async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = []
  const page = await renderPage(sampleState(), (url, init) => {
    if (url.includes('/dsh-ollama/models/ping')) {
      calls.push({ url, method: init?.method ?? 'GET', body: String(init?.body ?? '') })
      return json({
        ok: true,
        modelId: 'model-1',
        accountLabel: 'Alpha',
        transport: 'native',
        ttftMs: 42,
        totalMs: 55,
        httpStatus: 200,
      })
    }
    if (url.includes('/dsh-ollama/config/export')) {
      calls.push({ url, method: init?.method ?? 'GET' })
      return json({
        schemaVersion: 1,
        exportedAt: new Date(0).toISOString(),
        pluginVersion: '0.1.50',
        modelOverrides: {},
        accountRules: [],
        accountLabels: ['default'],
        pinnedModels: [],
        hiddenModels: [],
        fallbackChains: [],
        profiles: [],
        toolPriorityPatterns: [],
        toolExcludePatterns: [],
        budgetGuardrails: {},
        showSidebarQuota: false,
        defaultTransport: 'native',
      })
    }
    if (url.includes('/dsh-ollama/config/import')) {
      calls.push({ url, method: init?.method ?? 'GET', body: String(init?.body ?? '') })
      const body = JSON.parse(String(init?.body ?? '{}')) as { dryRun?: boolean }
      return json({
        ok: true,
        dryRun: body.dryRun === true,
        applied: body.dryRun !== true,
        changes: [{ field: 'showSidebarQuota', before: false, after: true }],
        warnings: ['unmatched account ghost'],
      })
    }
    if (url.includes('/dsh-ollama/diagnostics')) {
      calls.push({ url, method: init?.method ?? 'GET' })
      return json({
        generatedAt: new Date(0).toISOString(),
        pluginVersion: '0.1.50',
        nodeVersion: 'v22.0.0',
        platform: 'linux',
        dshHostVersion: null,
        defaultTransport: 'native',
        showSidebarQuota: false,
        accountCount: 2,
        accountRulesCount: 0,
        modelOverridesCount: 0,
        health: { ok: true, circuit: { state: 'closed' } },
        cooldowns: [],
        catalogCache: null,
        recentRequests: [],
        markdown: '## Ollama Cloud diagnostics\n\n- Plugin: 0.1.50',
      })
    }
    return undefined
  })
  try {
    const text = page.div.textContent ?? ''
    assert.match(text, /Config portability/)
    assert.match(text, /Diagnostics/)
    const buttons = Array.from(page.div.querySelectorAll('button')) as HTMLButtonElement[]
    const testButton = buttons.find((button) => button.textContent === t('pingModel'))
    assert.ok(testButton !== undefined)
    await act(async () => {
      testButton.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    assert.ok(calls.some((entry) => entry.url.includes('/models/ping')
      && JSON.parse(entry.body).modelId === 'model-1'))
    assert.match(page.div.textContent ?? '', /OK · Alpha · native · TTFT 42ms · 55ms/)

    const exportButton = buttons.find((button) => button.textContent === t('exportConfig'))
    assert.ok(exportButton !== undefined)
    await act(async () => {
      exportButton.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    assert.ok(calls.some((entry) => entry.url.includes('/config/export')))
    const exported = page.div.querySelector('textarea[aria-label="' + t('exportedConfig') + '"]') as HTMLTextAreaElement | null
    assert.ok(exported !== null)
    assert.match(exported.value, /"schemaVersion": 1/)

    const copyButton = buttons.find((button) => button.textContent === t('copyDiagnostics'))
    assert.ok(copyButton !== undefined)
    await act(async () => {
      copyButton.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    assert.ok(calls.some((entry) => entry.url.includes('/diagnostics')))
    const diagnosticText = page.div.querySelector('textarea[aria-label="' + t('diagnostics') + '"]') as HTMLTextAreaElement | null
    const pageText = page.div.textContent ?? ''
    assert.ok(diagnosticText?.value.includes('## Ollama Cloud diagnostics') === true
      || pageText.includes(t('diagnosticsCopied')))
  } finally {
    await page.restore()
  }
})

test('account key buffer stays with its row after removing another account', async () => {
  const page = await renderPage()
  try {
    const labelFor = (label: string): string => `${t('pasteKey')} (${label})`
    const alphaInput = page.div.querySelector(`input[aria-label="${labelFor('Alpha')}"]`) as HTMLInputElement | null
    const betaInput = page.div.querySelector(`input[aria-label="${labelFor('Beta')}"]`) as HTMLInputElement | null
    assert.ok(alphaInput !== null && betaInput !== null)
    await setInput(betaInput!, 'secret-beta')
    assert.equal(betaInput!.value, 'secret-beta')
    const primaryKey = page.div.querySelector(`input[aria-label="${t('pasteKey')}"]`) as HTMLInputElement | null
    assert.ok(primaryKey !== null)
    await setInput(primaryKey, 'typed')
    assert.equal(betaInput!.value, 'secret-beta', 'controlled input keeps typed value across a rerender')
    const alphaBlock = alphaInput!.closest('.ocl-account-block') as HTMLElement | null
    assert.ok(alphaBlock !== null)
    const removeAlpha = Array.from(alphaBlock!.querySelectorAll('button'))
      .find((button) => button.textContent === t('removeAccount'))
    assert.ok(removeAlpha !== undefined)
    await act(async () => { (removeAlpha as HTMLButtonElement).click() })
    const betaAfter = page.div.querySelector(`input[aria-label="${labelFor('Beta')}"]`) as HTMLInputElement | null
    assert.ok(betaAfter !== null)
    assert.equal(betaAfter!.value, 'secret-beta')
    assert.equal(page.div.querySelector(`input[aria-label="${labelFor('Alpha')}"]`), null)
  } finally {
    await page.restore()
  }
})

test('quota card keeps a user collapse across state updates', async () => {
  const page = await renderPage()
  try {
    const details = Array.from(page.div.querySelectorAll('details')).find((entry) =>
      (entry.querySelector('summary')?.textContent ?? '').includes(t('quota'))) as HTMLDetailsElement | undefined
    assert.ok(details !== undefined)
    assert.equal(details.open, true)
    await act(async () => {
      details.open = false
      details.dispatchEvent(new win.Event('toggle'))
    })
    assert.equal(details.open, false)
    const keyInput = page.div.querySelector(`input[aria-label="${t('pasteKey')}"]`) as HTMLInputElement | null
    assert.ok(keyInput !== null)
    await setInput(keyInput, 'typed')
    assert.equal(details.open, false)
  } finally {
    await page.restore()
  }
})

test('model override reset also clears the per-model transport override', async () => {
  const draft = draftOf(sampleState())
  draft.modelTransports['model-1'] = 'openai-chat'
  const state = sampleState()
  const model = state.models[0]!
  let updated: Partial<typeof draft> | undefined
  const div = win.document.createElement('div')
  win.document.body.appendChild(div)
  const root = createRoot(div as never)
  try {
    await act(async () => {
      root.render(
        <ModelOverrideEditor
          model={model}
          draft={draft}
          t={t}
          update={(patch) => { updated = patch }}
          close={() => {}}
        />,
      )
    })
    const resetButton = Array.from(div.querySelectorAll('button'))
      .find((button) => button.textContent === t('resetToLive'))
    assert.ok(resetButton !== undefined)
    await act(async () => { (resetButton as HTMLButtonElement).click() })
    assert.ok(updated !== undefined)
    assert.equal(updated.modelTransports?.['model-1'], undefined)
  } finally {
    await act(async () => { root.unmount() })
    div.remove()
  }
})
