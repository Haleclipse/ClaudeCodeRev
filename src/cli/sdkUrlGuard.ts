import { ALLOWED_OAUTH_BASE_URLS } from '../constants/oauth.js'

const quote = (value: string) => JSON.stringify(value)

// The only hosts --sdk-url may point at
const APPROVED_SDK_URL_HOSTS = new Set([
  'api.anthropic.com',
  'api-staging.anthropic.com',
  ...ALLOWED_OAUTH_BASE_URLS.map(url => new URL(url).hostname),
])

/**
 * Check a --sdk-url value: it has to be a wss:// or https:// URL on an
 * approved Anthropic host. Returns why it is rejected, or null if accepted.
 */
export function validateSdkUrlHost(sdkUrl: string): string | null {
  let url: URL
  try {
    url = new URL(sdkUrl)
  } catch {
    return `could not parse ${quote(sdkUrl)} as a URL`
  }
  if (APPROVED_SDK_URL_HOSTS.has(url.hostname)) {
    if (url.protocol !== 'wss:' && url.protocol !== 'https:') {
      return `scheme ${quote(url.protocol)} is not permitted for host ${quote(url.hostname)}; only wss:// and https:// are accepted`
    }
    return null
  }
  return `host ${quote(url.hostname)} is not an approved Anthropic endpoint`
}
