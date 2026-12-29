export type ToolCallRepairKind =
  | 'markdown-fence'
  | 'trailing-comma'
  | 'raw-control-chars'
  | 'double-serialized'

export interface ToolCallRepairSuccess {
  readonly ok: true
  readonly value: Record<string, unknown>
  readonly argumentsText: string
  readonly repair?: ToolCallRepairKind
}

export interface ToolCallRepairFailure {
  readonly ok: false
}

export type ToolCallRepairResult = ToolCallRepairSuccess | ToolCallRepairFailure

export interface ToolCallRepairOptions {
  /** A stream cut off by max tokens must not be completed or guessed. */
  readonly truncated?: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsedObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown
    return isPlainObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function stripFence(text: string): { text: string; changed: boolean } {
  const start = text.indexOf('```')
  if (start !== 0) return { text, changed: false }
  const firstLineEnd = text.indexOf('\n')
  const header = (firstLineEnd < 0 ? text.slice(3) : text.slice(3, firstLineEnd)).trim().toLowerCase()
  if (header !== '' && header !== 'json' && header !== 'jsonc') return { text, changed: false }
  if (firstLineEnd < 0) return { text, changed: false }
  const end = text.lastIndexOf('```')
  if (end <= firstLineEnd) return { text, changed: false }
  const inner = text.slice(firstLineEnd + 1, end).trim()
  return inner === '' ? { text, changed: false } : { text: inner, changed: true }
}

function removeTrailingCommas(text: string): { text: string; changed: boolean } {
  let out = ''
  let changed = false
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? ''
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === ',') {
      let look = index + 1
      while (look < text.length) {
        const next = text[look]
        if (next === ' ' || next === '\t' || next === '\n' || next === '\r') look += 1
        else break
      }
      const after = text[look]
      if (after === '}' || after === ']') {
        changed = true
        continue
      }
    }
    out += char
  }
  return { text: out, changed }
}

function escapeRawControlChars(text: string): { text: string; changed: boolean } {
  let out = ''
  let changed = false
  let inString = false
  let escaped = false
  for (const char of text) {
    if (inString) {
      if (escaped) {
        out += char
        escaped = false
        continue
      }
      if (char === '\\') {
        out += char
        escaped = true
        continue
      }
      if (char === '"') {
        out += char
        inString = false
        continue
      }
      if (char === '\n') {
        out += '\\n'
        changed = true
        continue
      }
      if (char === '\r') {
        out += '\\r'
        changed = true
        continue
      }
      if (char === '\t') {
        out += '\\t'
        changed = true
        continue
      }
      out += char
      continue
    }
    if (char === '"') inString = true
    out += char
  }
  return { text: out, changed }
}

function unwrapDoubleSerialized(text: string): { text: string; parsed?: Record<string, unknown>; changed: boolean } {
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed !== 'string') return { text, changed: false }
    const trimmed = parsed.trim()
    if (!trimmed.startsWith('{')) return { text, changed: false }
    const inner = parsedObject(trimmed)
    if (inner !== undefined) return { text: trimmed, parsed: inner, changed: true }
    return { text: trimmed, changed: true }
  } catch {
    return { text, changed: false }
  }
}

/**
 * Deterministic, bounded repair of slightly malformed tool-call arguments.
 * Valid objects and valid JSON pass through the fast path unchanged. A
 * truncated stream is never completed: partial structures stay untouched.
 */
export function repairToolCallArguments(
  raw: unknown,
  options: ToolCallRepairOptions = {},
): ToolCallRepairResult {
  if (isPlainObject(raw)) {
    return { ok: true, value: raw, argumentsText: JSON.stringify(raw) }
  }
  if (typeof raw !== 'string') return { ok: false }
  const original = raw.trim()
  if (original === '') return { ok: false }

  const direct = parsedObject(original)
  if (direct !== undefined) {
    return { ok: true, value: direct, argumentsText: original }
  }

  if (options.truncated === true) return { ok: false }

  const repairs: ToolCallRepairKind[] = []
  let text = original

  const fenced = stripFence(text)
  if (fenced.changed) {
    text = fenced.text
    repairs.push('markdown-fence')
  }

  const unwrapped = unwrapDoubleSerialized(text)
  if (unwrapped.changed) {
    text = unwrapped.text
    repairs.push('double-serialized')
    if (unwrapped.parsed !== undefined) {
      return {
        ok: true,
        value: unwrapped.parsed,
        argumentsText: JSON.stringify(unwrapped.parsed),
        repair: 'double-serialized',
      }
    }
  }

  const noTrailing = removeTrailingCommas(text)
  if (noTrailing.changed) {
    text = noTrailing.text
    repairs.push('trailing-comma')
  }

  const escaped = escapeRawControlChars(text)
  if (escaped.changed) {
    text = escaped.text
    repairs.push('raw-control-chars')
  }

  const repaired = parsedObject(text)
  if (repaired !== undefined) {
    return {
      ok: true,
      value: repaired,
      argumentsText: JSON.stringify(repaired),
      ...(repairs.length === 0 ? {} : { repair: repairs[0] }),
    }
  }

  if (repairs.length === 0) {
    const unwrappedAfter = unwrapDoubleSerialized(original)
    if (unwrappedAfter.parsed !== undefined) {
      return {
        ok: true,
        value: unwrappedAfter.parsed,
        argumentsText: JSON.stringify(unwrappedAfter.parsed),
        repair: 'double-serialized',
      }
    }
  }

  return { ok: false }
}
