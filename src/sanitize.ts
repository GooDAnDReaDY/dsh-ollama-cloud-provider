const SECRET_QUERY = new Set([
  'api_key', 'apikey', 'key', 'token', 'access_token', 'refresh_token',
  'password', 'passwd', 'secret', 'client_secret', 'sig', 'signature',
  'credential', 'code', 'auth',
])

const MAX_TEXT = 300

export function redactText(value: string, max = MAX_TEXT): string {
  let text = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[redacted]')
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*[^\s&,"']+/gi, '$1=[redacted]')
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

export function sanitizeUrl(raw: string): string {
  try {
    const url = new URL(raw)
    url.username = ''
    url.password = ''
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET_QUERY.has(key.toLowerCase())) url.searchParams.delete(key)
    }
    return url.toString().replace(/\/$/, '')
  } catch {
    return redactText(raw)
  }
}

export function safeErrorMessage(error: unknown, fallback = 'request failed'): string {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : fallback
  return redactText(text === '' ? fallback : text)
}

const DIAGNOSTIC_TEXT_LIMIT = 32 * 1024
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Stronger scrub for diagnostics: preserve newlines, hide paths, IPs, keys and headers. */
export function sanitizeDiagnosticsText(value: string, max = DIAGNOSTIC_TEXT_LIMIT): string {
  let text = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  text = text
    .replace(/\b(?:Authorization|Proxy-Authorization)\s*:\s*[^\n]*/gi, 'Authorization: [redacted]')
    .replace(/\b(?:Set-Cookie|Cookie)\s*:\s*[^\n]*/gi, 'Cookie: [redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, 'sk-[redacted]')
    .replace(/\b(?:ollama|ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]{4,}\b/gi, '[redacted]')
    .replace(/\b(api[_-]?key|token|secret|password|authorization|cookie)\s*[:=]\s*(?!\[redacted\])[^\s&,"'\n]+/gi, '$1=[redacted]')
    .replace(/([A-Za-z]:\\Users\\)[^\\/\s]+/gi, 'C:\\Users\\<user>')
    .replace(/\/home\/[^/\s]+/g, '/home/<user>')
    .replace(/\/Users\/[^/\s]+/g, '/Users/<user>')
    .replace(
      /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g,
      '[private-ip]',
    )
    .replace(
      /(?<![0-9a-f:])(?:f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)(?:[0-9a-f]{0,4}:){0,7}[0-9a-f]{0,4}(?![0-9a-f:])/gi,
      '[private-ip]',
    )
    .replace(/(?<![0-9a-f:])(?:\[?::1\]?)(?![0-9a-f:])/gi, '[private-ip]')
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

/** Recursive allowlist-friendly sanitizer for diagnostic payload values. */
export function sanitizeDiagnosticValue(value: unknown, depth = 0): unknown {
  if (depth > 20) return '[truncated]'
  if (typeof value === 'string') return sanitizeDiagnosticsText(value, 2_000)
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean' || value === null || value === undefined) return value
  if (Array.isArray(value)) return value.map((entry) => sanitizeDiagnosticValue(entry, depth + 1))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (UNSAFE_KEYS.has(key)) continue
      out[key] = sanitizeDiagnosticValue(entry, depth + 1)
    }
    return out
  }
  return undefined
}
