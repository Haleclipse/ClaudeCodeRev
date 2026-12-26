import { randomBytes } from 'crypto'

// Stands in for `*` so that a wildcard pattern can be parsed by `new URL`
const WILDCARD_PLACEHOLDER = `zzwildcard${randomBytes(8).toString('hex')}zz`

/**
 * Check if a URL matches a pattern with wildcard support, comparing protocol,
 * hostname, port and path separately.
 * Examples:
 *   "https://example.com/*" matches "https://example.com/api/v1"
 *   "https://*.example.com/*" matches "https://api.example.com/path"
 *   "https://example.com:*\/*" matches any port
 */
export function urlMatchesPattern(url: string, pattern: string): boolean {
  if (pattern === '*') return true
  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    return false
  }
  const substituted = pattern.replaceAll('*', WILDCARD_PLACEHOLDER)
  let anyPort = false
  let parsedPattern: URL | undefined
  try {
    parsedPattern = new URL(substituted)
  } catch {
    // A wildcard port doesn't parse; substitute a port and accept any
    const withPort = substituted.replace(
      new RegExp(`:${WILDCARD_PLACEHOLDER}(?=[/?#]|$)`),
      ':0',
    )
    if (withPort !== substituted) {
      try {
        parsedPattern = new URL(withPort)
        anyPort = true
      } catch {}
    }
  }
  if (!parsedPattern) {
    // Not a parseable URL pattern: match the whole string, with `*` stopping
    // at `/`
    const target = `${parsedUrl.protocol}//${parsedUrl.host}${parsedUrl.pathname}${parsedUrl.search}`
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`^${escaped.replaceAll('*', '[^/]*')}$`).test(target)
  }
  if (
    parsedPattern.protocol !== `${WILDCARD_PLACEHOLDER}:` &&
    parsedPattern.protocol !== parsedUrl.protocol
  ) {
    return false
  }
  const hostname = parsedUrl.hostname.replace(/\.$/, '').toLowerCase()
  const patternHostname = parsedPattern.hostname
    .replace(/\.$/, '')
    .toLowerCase()
  const hostnameRegex = patternHostname
    .replaceAll(WILDCARD_PLACEHOLDER, '*')
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '[^/]*')
  if (!new RegExp(`^${hostnameRegex}$`).test(hostname)) return false
  if (
    parsedPattern.port === '' &&
    parsedPattern.hostname.includes(WILDCARD_PLACEHOLDER)
  ) {
    anyPort = true
  }
  if (!anyPort && parsedPattern.port !== parsedUrl.port) return false
  if (
    (parsedPattern.pathname === '/' || parsedPattern.pathname === '') &&
    parsedPattern.search === '' &&
    !substituted.endsWith('/')
  ) {
    return true
  }
  const pathRegex = (parsedPattern.pathname + parsedPattern.search)
    .replaceAll(WILDCARD_PLACEHOLDER, '*')
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*')
  return new RegExp(`^${pathRegex}$`).test(
    parsedUrl.pathname + parsedUrl.search,
  )
}
