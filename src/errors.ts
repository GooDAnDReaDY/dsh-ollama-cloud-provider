import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, isContextWindowExceededError } from '@deepseek-ai/dsh-llm'

import { redactText } from './sanitize.ts'
import { parseRetryAfter } from './retry.ts'

interface ProviderErrorBody {
  message?: string
  type?: string
}

function parseErrorBody(text: string): ProviderErrorBody {
  try {
    const body = JSON.parse(text) as unknown
    if (typeof body !== 'object' || body === null) return {}
    const outer = body as Record<string, unknown>
    const nested = outer.error
    if (typeof nested === 'string') return { message: nested }
    if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
      const error = nested as Record<string, unknown>
      return {
        ...(typeof error.type === 'string' ? { type: error.type } : {}),
        ...(typeof error.message === 'string' ? { message: error.message } : {}),
      }
    }
    return {
      ...(typeof outer.type === 'string' ? { type: outer.type } : {}),
      ...(typeof outer.message === 'string' ? { message: outer.message } : {}),
    }
  } catch {
    return {}
  }
}

function retryAfterMs(headers: Headers): number | undefined {
  return parseRetryAfter(headers.get('retry-after'))
}

function isQuotaText(detail: string): boolean {
  return /\bquota\b/.test(detail)
    || detail.includes('usage limit')
    || detail.includes('usage_limit')
    || detail.includes('limit reached')
    || detail.includes('insufficient credit')
    || detail.includes('insufficient balance')
    || detail.includes('insufficient funds')
    || detail.includes('credit balance')
    || detail.includes('out of credit')
    || detail.includes('payment required')
    || detail.includes('allowance')
}

const CONTEXT_LIMIT_MIN = 1024
const CONTEXT_LIMIT_MAX = 2_000_000

export function isContextLengthText(text: string): boolean {
  const detail = text.toLowerCase()
  return detail.includes('context length')
    || detail.includes('context_length')
    || detail.includes('num_ctx')
    || detail.includes('maximum context')
    || detail.includes('context window exceeded')
    || detail.includes('prompt too long')
    || detail.includes('too many tokens')
}

const LIMIT_PATTERNS: readonly RegExp[] = [
  /\bmaximum(?:\s+(?:allowed|context|token|tokens))?(?:\s+(?:length|size|window))?\s*(?:is|of|:|=)\s*(\d[\d,_]*)/i,
  /\bmax(?:imum)?\s+context(?:\s+(?:length|window|size))?\s*(?:is|of|:|=)?\s*(\d[\d,_]*)/i,
  /\bcontext\s+(?:length|window)\s*(?:exceeded|exceeds|too\s+long)?[^0-9]{0,24}(\d[\d,_]{3,})/i,
  /\bnum_ctx\b[^0-9]{0,20}(\d[\d,_]*)/i,
  /\blimit\s*(?:is|of|:|=)\s*(\d[\d,_]*)/i,
  /(\d[\d,_]{3,})\s*tokens?\b/i,
]

/** Parse the factual context ceiling from an upstream error message. */
export function parseContextLimit(text: string): number | undefined {
  for (const pattern of LIMIT_PATTERNS) {
    const match = pattern.exec(text)
    if (match === null) continue
    const raw = match[1]
    if (raw === undefined) continue
    const value = Number(raw.replace(/[,_]/g, ''))
    if (!Number.isInteger(value) || value < CONTEXT_LIMIT_MIN || value > CONTEXT_LIMIT_MAX) continue
    return value
  }
  return undefined
}

/**
 * Classify an unclassified provider status with the harness `HTTP_<number>`
 * code. `BuiltinLlmFailureCode` accepts that shape for any status, so a status
 * the taxonomy has no dedicated name for stays routable instead of borrowing a
 * code that means something else.
 */
export function httpCode(status: number): `HTTP_${number}` {
  return `HTTP_${Math.trunc(status) as number}`
}

/**
 * Translate an Ollama Cloud HTTP failure into the harness failure taxonomy.
 * Ollama reports everything as `{"error": "..."}`, so both the status and the
 * message matter.
 */
export function classifyResponseError(status: number, text: string, headers: Headers): LlmError {
  const body = parseErrorBody(text)
  const message = redactText(body.message ?? (text.trim() === '' ? `HTTP ${status}` : text.trim().slice(0, 500)))
  const detail = `${body.type ?? ''} ${message}`.toLowerCase()
  const retry = retryAfterMs(headers)
  const options = { status, ...(retry === undefined || retry <= 0 ? {} : { providerRetryAfterMs: retry }) }
  const quota = isQuotaText(detail)
  const contextExceeded = isContextWindowExceededError(detail) || isContextLengthText(detail)

  if (status === 402 || (quota && status !== 401 && !contextExceeded)) {
    return new LlmError(`Ollama Cloud quota is exhausted: ${message}`, 'QUOTA', options)
  }
  if (status === 401 || status === 403) {
    return new LlmError(
      `Ollama Cloud rejected the credential: ${message}. Create a key at`
      + ' https://ollama.com/settings/keys and store it through the credentials service.',
      'INVALID_CREDENTIAL',
      options,
    )
  }
  if (status === 404) {
    return new LlmError(
      `Ollama Cloud does not serve this model: ${message}. Refresh the catalog and`
      + ' check that the id matches the cloud list exactly.',
      'MODEL_UNSUPPORTED',
      options,
    )
  }
  if (status === 429) {
    return new LlmError(`Ollama Cloud rate-limited the request: ${message}`, 'RATE_LIMIT', options)
  }
  if (contextExceeded) {
    const limit = parseContextLimit(detail)
    const advice = limit === undefined
      ? 'Reduce the conversation context or adjust num_ctx.'
      : `Actual context limit: ${limit} tokens. Reduce the conversation context or adjust num_ctx.`
    return new LlmError(
      `Ollama Cloud rejected the request: context window exceeded: ${message}. ${advice}`,
      CONTEXT_WINDOW_EXCEEDED_CODE,
      options,
    )
  }
  if (/does not support (?:images?|vision|tools?)|unsupported (?:image|tool)|image (?:input|modality) is not supported|tools? (?:are|is) not supported/i.test(detail)) {
    return new LlmError(
      `Ollama Cloud model does not accept this request: ${message}`,
      'MODEL_UNSUPPORTED',
      options,
    )
  }
  if (/request (?:body|entity) too large|payload too large|node count cannot exceed|maximum (?:request|body) size/i.test(detail)) {
    return new LlmError(
      `Ollama Cloud rejected the request body as too large: ${message}`,
      httpCode(status),
      options,
    )
  }
  if (status === 408 || status === 504) {
    return new LlmError(`Ollama Cloud timed out (HTTP ${status}): ${message}`, 'TIMEOUT', options)
  }
  if (status === 503) {
    return new LlmError(
      `Ollama Cloud is at its concurrency limit or temporarily unavailable: ${message}`,
      'SERVER',
      options,
    )
  }
  if (status >= 500) {
    return new LlmError(`Ollama Cloud gateway error (HTTP ${status}): ${message}`, 'SERVER', options)
  }
  return new LlmError(`Ollama Cloud request failed (HTTP ${status}): ${message}`, httpCode(status), options)
}

/** Parse an in-band error object, when a stream reports one. */
export function classifyStreamError(value: unknown, status = 200): LlmError | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record.error === undefined) return undefined
  return classifyResponseError(status, JSON.stringify(value), new Headers())
}
