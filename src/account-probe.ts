import { bestEffortFailed } from './best-effort.ts'
import { redactText } from './sanitize.ts'

export interface AccountProbeInput {
  readonly accountId: string
  readonly key: string
  readonly cooldownUntil?: number
  readonly cooldownReason?: string
  readonly modelScopedCooldownsCount?: number
}

export interface AccountProbeRow {
  readonly accountId: string
  readonly label: string
  readonly ok: boolean
  readonly httpStatus: number | null
  readonly latencyMs: number
  readonly cooldownUntil: number
  readonly cooldownReason: string
  readonly modelScopedCooldownsCount: number
  readonly errorSummary: string
}

export interface ProbeOptions {
  readonly url: string
  readonly fetchImpl?: typeof fetch
  readonly userAgent: string
  readonly timeoutMs?: number
  readonly concurrency?: number
  readonly now?: () => number
}

const DEFAULT_TIMEOUT_MS = 8_000
const DEFAULT_CONCURRENCY = 3

function errorSummaryOf(status: number): string {
  return `HTTP ${status}`
}

async function discardBody(body: Response['body'], label: string): Promise<void> {
  if (body === null || body === undefined) return
  try {
    await body.cancel()
  } catch (error) {
    bestEffortFailed(label, error)
  }
}

async function probeOne(input: AccountProbeInput, options: ProbeOptions): Promise<AccountProbeRow> {
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const started = now()
  let ok = false
  let httpStatus: number | null = null
  let errorSummary = ''
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
      reject(new Error(`timeout after ${timeoutMs}ms`))
    }, timeoutMs)
  })
  const request = (async () => {
    const response = await fetchImpl(options.url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${input.key}`,
        accept: 'application/json',
        'user-agent': options.userAgent,
      },
      redirect: 'error',
      signal: controller.signal,
    })
    if (timedOut) await discardBody(response.body, 'account probe late response cancel failed')
    return response
  })()
  try {
    const response = await Promise.race([request, timeout])
    httpStatus = response.status
    await discardBody(response.body, 'account probe body cancel failed')
    ok = response.status >= 200 && response.status < 300
    if (!ok) errorSummary = errorSummaryOf(response.status)
  } catch (error) {
    errorSummary = timedOut || controller.signal.aborted
      ? `timeout after ${timeoutMs}ms`
      : redactText(error instanceof Error ? error.message : 'request failed')
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  return {
    accountId: input.accountId,
    label: input.accountId,
    ok,
    httpStatus,
    latencyMs: Math.max(0, now() - started),
    cooldownUntil: input.cooldownUntil ?? 0,
    cooldownReason: input.cooldownReason ?? '',
    modelScopedCooldownsCount: input.modelScopedCooldownsCount ?? 0,
    errorSummary,
  }
}

/** Probe accounts with bounded concurrency; response payloads never include keys. */
export async function probeAccountKeys(
  inputs: readonly AccountProbeInput[],
  options: ProbeOptions,
): Promise<AccountProbeRow[]> {
  const concurrency = Math.max(1, Math.min(8, Math.trunc(options.concurrency ?? DEFAULT_CONCURRENCY)))
  const results: AccountProbeRow[] = new Array(inputs.length)
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor
      cursor += 1
      const input = inputs[index]
      if (input === undefined) return
      results[index] = await probeOne(input, options)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, inputs.length) }, () => worker()))
  return results
}
