import { isIP } from 'node:net'

export interface EndpointCheck {
  ok: boolean
  value?: string
  error?: string
}

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
  'instance-data',
])

function isBlockedV4(address: string): boolean {
  return address.startsWith('169.254.')
    || address === '100.100.100.200'
    || address === '192.0.0.192'
}

function mappedV4(host: string): string | undefined {
  if (!host.startsWith('::ffff:')) return undefined
  const tail = host.slice(7)
  if (isIP(tail) === 4) return tail
  const match = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail)
  if (match === null) return undefined
  const high = Number.parseInt(match[1] as string, 16)
  const low = Number.parseInt(match[2] as string, 16)
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`
}

function isLinkLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
  if (host === '0.0.0.0' || host === '::') return true
  const family = isIP(host)
  if (family === 4) return isBlockedV4(host)
  if (family === 6) {
    const embedded = mappedV4(host)
    if (embedded !== undefined) return isBlockedV4(embedded)
    return /^fe[89ab]/.test(host) || host === 'fd00:ec2::254'
  }
  return METADATA_HOSTS.has(host)
}

/**
 * Endpoint URLs carry the API key, so only an absolute http(s) URL without
 * embedded credentials or a fragment is accepted, and link-local/metadata
 * addresses are refused.
 */
export function checkEndpoint(field: string, value: unknown): EndpointCheck {
  if (typeof value !== 'string' || value.trim() === '') {
    return { ok: false, error: `${field} must be a non-empty URL` }
  }
  const candidate = value.trim()
  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    return { ok: false, error: `${field} must be an absolute URL` }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: `${field} must use http or https` }
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, error: `${field} must not embed credentials` }
  }
  if (url.hash !== '') {
    return { ok: false, error: `${field} must not contain a fragment` }
  }
  if (isLinkLocalHost(url.hostname)) {
    return { ok: false, error: `${field} must not target a link-local address` }
  }
  return { ok: true, value: candidate }
}

export function endpointOr(value: unknown, field: string, fallback: string): string {
  const checked = checkEndpoint(field, value)
  return checked.ok ? checked.value ?? fallback : fallback
}
