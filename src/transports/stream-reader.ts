import { LlmError } from '@deepseek-ai/dsh-llm'

import { bestEffortFailed } from '../best-effort.ts'

export type ChunkTimeoutKind = 'first_chunk_timeout' | 'idle_chunk_timeout'

export function chunkTimeoutError(kind: ChunkTimeoutKind, timeoutMs: number): LlmError {
  return new LlmError(
    kind === 'first_chunk_timeout'
      ? `Ollama Cloud stream timed out before the first chunk (first_chunk_timeout after ${timeoutMs}ms)`
      : `Ollama Cloud stream went idle for ${timeoutMs}ms (idle_chunk_timeout)`,
    'TIMEOUT',
  )
}

/** Read one stream chunk, rejecting with TIMEOUT or AbortError instead of hanging. */
export async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  label: string,
  kind: ChunkTimeoutKind = 'idle_chunk_timeout',
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal?.aborted === true) throw signal.reason
  return await new Promise((resolve, reject) => {
    let settled = false
    const finish = (action: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      action()
    }
    const timer = setTimeout(() => {
      finish(() => reject(chunkTimeoutError(kind, timeoutMs)))
      void reader.cancel().catch((err: unknown) => bestEffortFailed(`${label}:cancel`, err))
    }, Math.max(0, timeoutMs))
    timer.unref?.()
    const onAbort = () => {
      finish(() => reject(signal?.reason ?? new DOMException('aborted', 'AbortError')))
      void reader.cancel().catch((err: unknown) => bestEffortFailed(`${label}:cancel`, err))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    reader.read().then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    )
  })
}

/**
 * Read a whole response body with the same split timeouts as streams: the
 * first bytes are bounded by firstChunkTimeoutMs, subsequent pauses by
 * idleTimeoutMs, and cancellation aborts the read. Used by the non-SSE JSON
 * fallback so a stalled body cannot hang past the configured timeout.
 */
export async function readBodyText(
  body: ReadableStream<Uint8Array>,
  idleTimeoutMs: number,
  signal: AbortSignal | undefined,
  label: string,
  firstChunkTimeoutMs = idleTimeoutMs,
  maxBytes = 1_000_000,
): Promise<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let sawChunk = false
  const firstDeadline = Date.now() + firstChunkTimeoutMs
  try {
    for (;;) {
      const timeoutMs = sawChunk ? idleTimeoutMs : firstDeadline - Date.now()
      if (!sawChunk && timeoutMs <= 0) throw chunkTimeoutError('first_chunk_timeout', firstChunkTimeoutMs)
      const result = await readWithIdleTimeout(
        reader,
        sawChunk ? idleTimeoutMs : timeoutMs,
        signal,
        label,
        sawChunk ? 'idle_chunk_timeout' : 'first_chunk_timeout',
      )
      if (result.done) break
      sawChunk = true
      text += decoder.decode(result.value, { stream: true })
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new LlmError('Ollama Cloud response is too large', 'MALFORMED_RESPONSE')
      }
    }
    text += decoder.decode()
    return text
  } finally {
    await reader.cancel().catch((err: unknown) => bestEffortFailed(`${label}:cancel`, err))
    try {
      reader.releaseLock()
    } catch (error) {
      bestEffortFailed(`${label}:release`, error)
    }
  }
}
