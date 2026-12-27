// Domains Anthropic operates
const ANTHROPIC_OPERATED_HOSTNAME =
  /(^|\.)(anthropic\.com|claude\.ai|claude\.com)$/i

/** Whether a URL (or a bare host) is on a domain Anthropic operates. */
export function isAnthropicOperatedUrl(url: string): boolean {
  let hostname: string
  try {
    hostname = new URL(url).hostname
  } catch {
    // Not a full URL: take what comes before the first "/" or ":"
    hostname = url.match(/^[^/:]+/)?.[0] ?? url
  }
  if (hostname.endsWith('.')) hostname = hostname.slice(0, -1)
  return ANTHROPIC_OPERATED_HOSTNAME.test(hostname)
}
