import { createHash } from 'node:crypto'
import { readFileSync, unlinkSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { bestEffortFailed } from './best-effort.ts'
import type { OllamaCloudModelMeta } from './models.generated.ts'

const VERSION = 1
export const CALIBRATION_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const CALIBRATED_MIN = 1024
export const CALIBRATED_MAX = 2_000_000

export interface CalibrationEntry {
  readonly calibratedContextWindow: number
  readonly at: number
}

export interface CatalogSnapshot {
  readonly at: number
  readonly ids: readonly string[]
  readonly meta: Readonly<Record<string, OllamaCloudModelMeta>>
  readonly calibrated?: Readonly<Record<string, number>>
}

interface CacheFile extends Omit<CatalogSnapshot, 'calibrated'> {
  readonly version: number
  readonly baseURL: string
  readonly calibrated?: Readonly<Record<string, CalibrationEntry>>
}

const calibrated = new Map<string, CalibrationEntry>()
const calibratedLoaded = new Set<string>()

function isUnsafeKey(id: string): boolean {
  return id === '' || id === '__proto__' || id === 'constructor' || id === 'prototype'
}

export function catalogCachePath(): string {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'cache', 'dsh-ollama-cloud', 'catalog.json')
}

function isMeta(value: unknown): value is OllamaCloudModelMeta {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string'
    && typeof record.contextWindow === 'number'
    && Array.isArray(record.input)
    && Array.isArray(record.reasoning)
}

function parseCalibrated(value: unknown, now = Date.now()): Record<string, CalibrationEntry> {
  const out: Record<string, CalibrationEntry> = {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out
  for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isUnsafeKey(id)) continue
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const contextWindow = record.calibratedContextWindow
    const at = record.at
    if (typeof contextWindow !== 'number' || !Number.isInteger(contextWindow)) continue
    if (contextWindow < CALIBRATED_MIN || contextWindow > CALIBRATED_MAX) continue
    if (typeof at !== 'number' || !Number.isFinite(at)) continue
    if (at > now + 60_000 || now - at > CALIBRATION_TTL_MS) continue
    out[id] = { calibratedContextWindow: contextWindow, at }
  }
  return out
}

function parse(value: unknown): CacheFile | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.version !== VERSION || typeof record.baseURL !== 'string') return undefined
  if (typeof record.at !== 'number' || !Number.isFinite(record.at)) return undefined
  if (!Array.isArray(record.ids) || !record.ids.every((id) => typeof id === 'string' && id !== '')) return undefined
  if (typeof record.meta !== 'object' || record.meta === null || Array.isArray(record.meta)) return undefined
  const meta: Record<string, OllamaCloudModelMeta> = {}
  for (const [id, entry] of Object.entries(record.meta as Record<string, unknown>)) {
    if (isUnsafeKey(id)) continue
    if (isMeta(entry) && entry.id === id) meta[id] = entry
  }
  return {
    version: VERSION,
    baseURL: record.baseURL,
    at: record.at,
    ids: record.ids,
    meta,
    calibrated: parseCalibrated(record.calibrated),
  }
}

function calibrationKey(baseURL: string, id: string): string {
  return `${baseURL}|${id}`
}

function mergeCalibrated(baseURL: string, entries: Record<string, CalibrationEntry>): void {
  for (const [id, entry] of Object.entries(entries)) {
    const key = calibrationKey(baseURL, id)
    const current = calibrated.get(key)
    if (current === undefined || entry.at >= current.at) calibrated.set(key, entry)
  }
}

function loadCalibrationsSync(baseURL: string): void {
  if (calibratedLoaded.has(baseURL)) return
  calibratedLoaded.add(baseURL)
  try {
    const raw = JSON.parse(readFileSync(catalogCachePath(), 'utf8')) as unknown
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
    const record = raw as Record<string, unknown>
    if (record.baseURL !== baseURL) return
    mergeCalibrated(baseURL, parseCalibrated(record.calibrated))
  } catch (error) {
    // A missing or invalid cache simply has no calibrations yet.
    bestEffortFailed('calibration cache is unavailable', error)
  }
}

function freshCalibrated(baseURL: string, now = Date.now()): Record<string, CalibrationEntry> {
  const prefix = `${baseURL}|`
  const out: Record<string, CalibrationEntry> = {}
  for (const [key, entry] of calibrated) {
    if (!key.startsWith(prefix)) continue
    const id = key.slice(prefix.length)
    if (isUnsafeKey(id)) continue
    if (now - entry.at > CALIBRATION_TTL_MS || entry.at > now + 60_000) {
      calibrated.delete(key)
      continue
    }
    out[id] = entry
  }
  return out
}

/** Calibrated context ceiling for one model, when fresh; `undefined` otherwise. */
export function calibratedContextWindow(baseURL: string, id: string, now = Date.now()): number | undefined {
  loadCalibrationsSync(baseURL)
  const key = calibrationKey(baseURL, id)
  const entry = calibrated.get(key)
  if (entry === undefined) return undefined
  if (now - entry.at > CALIBRATION_TTL_MS || entry.at > now + 60_000) {
    calibrated.delete(key)
    return undefined
  }
  return entry.calibratedContextWindow
}

export async function loadCatalogSnapshot(baseURL: string): Promise<CatalogSnapshot | undefined> {
  try {
    const parsed = parse(JSON.parse(await readFile(catalogCachePath(), 'utf8')))
    if (parsed === undefined || parsed.baseURL !== baseURL) return undefined
    calibratedLoaded.add(baseURL)
    mergeCalibrated(baseURL, parsed.calibrated ?? {})
    const fresh = freshCalibrated(baseURL)
    return {
      at: parsed.at,
      ids: parsed.ids,
      meta: parsed.meta,
      ...(Object.keys(fresh).length === 0
        ? {}
        : {
            calibrated: Object.fromEntries(
              Object.entries(fresh).map(([id, entry]) => [id, entry.calibratedContextWindow]),
            ),
          }),
    }
  } catch {
    return undefined
  }
}

export async function saveCatalogSnapshot(
  baseURL: string,
  ids: readonly string[],
  meta: Readonly<Record<string, OllamaCloudModelMeta>>,
): Promise<void> {
  const path = catalogCachePath()
  const temp = `${path}.${process.pid}.${createHash('sha1').update(`${Date.now()}`).digest('hex').slice(0, 8)}.tmp`
  const fresh = freshCalibrated(baseURL)
  const payload: CacheFile = {
    version: VERSION,
    baseURL,
    at: Date.now(),
    ids,
    meta,
    ...(Object.keys(fresh).length === 0 ? {} : { calibrated: fresh }),
  }
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(temp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temp, path)
  } catch (error) {
    bestEffortFailed('catalog cache write failed', error)
    try {
      await unlink(temp)
    } catch (unlinkError) {
      bestEffortFailed('cleanup temp cache failed', unlinkError)
    }
  }
}

/** Persist one calibrated ceiling without discarding the catalog snapshot. */
export async function recordCalibratedContextWindow(
  baseURL: string,
  id: string,
  contextWindow: number,
  now = Date.now(),
): Promise<void> {
  if (isUnsafeKey(id)) return
  if (!Number.isInteger(contextWindow) || contextWindow < CALIBRATED_MIN || contextWindow > CALIBRATED_MAX) return
  calibratedLoaded.add(baseURL)
  calibrated.set(calibrationKey(baseURL, id), { calibratedContextWindow: contextWindow, at: now })
  const path = catalogCachePath()
  const temp = `${path}.${process.pid}.${createHash('sha1').update(`${Date.now()}`).digest('hex').slice(0, 8)}.tmp`
  let existing: CacheFile | undefined
  try {
    const parsed = parse(JSON.parse(await readFile(path, 'utf8')))
    if (parsed !== undefined && parsed.baseURL === baseURL) existing = parsed
  } catch {
    existing = undefined
  }
  const fresh = freshCalibrated(baseURL, now)
  const payload: CacheFile = existing !== undefined
    ? { ...existing, calibrated: fresh }
    : { version: VERSION, baseURL, at: 0, ids: [], meta: {}, calibrated: fresh }
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(temp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temp, path)
  } catch (error) {
    bestEffortFailed('calibration cache write failed', error)
    try {
      await unlink(temp)
    } catch (unlinkError) {
      bestEffortFailed('cleanup calibration temp failed', unlinkError)
    }
  }
}

/** Remove the persistent snapshot together with the in-memory cache. */
export function clearCatalogSnapshot(): void {
  calibrated.clear()
  calibratedLoaded.clear()
  try {
    unlinkSync(catalogCachePath())
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      bestEffortFailed('clear catalog snapshot failed', error)
    }
  }
}
