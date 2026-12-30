import axios from 'axios'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage } from '../../utils/errors.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { logFeatureOk, logFeatureSad } from '../analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'

type RegistryServer = {
  server?: {
    remotes?: Array<{ url: string }>
  }
}

type RegistryResponse = {
  servers?: RegistryServer[]
  metadata?: { nextCursor?: string }
}

type DirectoryServer = {
  type?: string
  remote?: { url?: string }
}

type DirectoryResponse = {
  servers?: DirectoryServer[]
  next_cursor?: string | null
}

// Directory visibility used when tengu_mcp_directory_visibility is unset or invalid
const DEFAULT_REGISTRY_VISIBILITY = [
  'commercial',
  'gsuite',
  'enterprise',
  'health',
]

// Page cap for both registry endpoints
const MAX_REGISTRY_PAGES = 20

type OfficialRegistryState = {
  // URLs stripped of query string and trailing slash — matches the
  // normalization done by getLoggingSafeMcpBaseUrl so direct Set.has() lookup
  // works.
  urls: Set<string> | undefined
}

function createOfficialRegistryState(): OfficialRegistryState {
  return { urls: undefined }
}

const officialRegistryState = createOfficialRegistryState()

function normalizeUrl(url: string): string | undefined {
  try {
    const u = new URL(url)
    u.search = ''
    u.username = ''
    u.password = ''
    u.hash = ''
    return u.toString().replace(/\/$/, '')
  } catch {
    return undefined
  }
}

function getRegistryVisibility(): string[] {
  const visibility = getFeatureValue_CACHED_MAY_BE_STALE<unknown>(
    'tengu_mcp_directory_visibility',
    DEFAULT_REGISTRY_VISIBILITY,
  )
  return Array.isArray(visibility) &&
    visibility.every(v => typeof v === 'string')
    ? visibility.filter(v => v.length > 0)
    : DEFAULT_REGISTRY_VISIBILITY
}

// mcp-registry/v0 endpoint: remotes[].url of each server, paginated by
// metadata.nextCursor
async function fetchLegacyRegistryUrls(
  visibility: string[],
): Promise<Set<string>> {
  const urls = new Set<string>()
  const visibilityParam = visibility.join(',')
  let cursor: string | undefined
  for (let page = 0; page < MAX_REGISTRY_PAGES; page++) {
    const params = new URLSearchParams({
      version: 'latest',
      limit: '100',
      visibility: visibilityParam,
    })
    if (cursor) params.set('cursor', cursor)
    const response = await axios.get<RegistryResponse>(
      `https://api.anthropic.com/mcp-registry/v0/servers?${params}`,
      { timeout: 5000 },
    )
    for (const entry of response.data.servers ?? []) {
      for (const remote of entry.server?.remotes ?? []) {
        const normalized = normalizeUrl(remote.url)
        if (normalized) {
          urls.add(normalized)
        }
      }
    }
    cursor = response.data.metadata?.nextCursor
    if (!cursor) break
  }
  return urls
}

// api/directory endpoint: remote.url of each remote-type server, paginated
// by next_cursor
async function fetchDirectoryUrls(visibility: string[]): Promise<Set<string>> {
  const urls = new Set<string>()
  const visibilityParam = visibility.join(',')
  let cursor: string | undefined
  for (let page = 0; page < MAX_REGISTRY_PAGES; page++) {
    const params = new URLSearchParams({
      limit: '500',
      visibility: visibilityParam,
    })
    if (cursor) params.set('cursor', cursor)
    const response = await axios.get<DirectoryResponse>(
      `https://api.anthropic.com/api/directory/servers?${params}`,
      { timeout: 5000 },
    )
    for (const entry of response.data.servers ?? []) {
      if (entry.type !== 'remote') continue
      const url = entry.remote?.url
      if (!url) continue
      const normalized = normalizeUrl(url)
      if (normalized) {
        urls.add(normalized)
      }
    }
    cursor = response.data.next_cursor ?? undefined
    if (!cursor) break
  }
  return urls
}

/**
 * Fire-and-forget fetch of the official MCP registry.
 * Populates officialRegistryState.urls for isOfficialMcpUrl lookups.
 */
export async function prefetchOfficialMcpUrls(): Promise<void> {
  if (isEssentialTrafficOnly()) {
    return
  }

  const useBff = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_mcp_directory_bff',
    false,
  )
  const source = (useBff
    ? 'bff'
    : 'legacy') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  const visibility = getRegistryVisibility()
  if (visibility.length === 0) {
    officialRegistryState.urls = new Set()
    logFeatureOk('mcp_registry_fetch')
    logEvent('tengu_mcp_registry_fetch', {
      source,
      success: true,
      url_count: 0,
      duration_ms: 0,
      empty_visibility: true,
    })
    return
  }

  const startedAt = Date.now()
  try {
    const urls = useBff
      ? await fetchDirectoryUrls(visibility)
      : await fetchLegacyRegistryUrls(visibility)
    officialRegistryState.urls = urls
    logForDebugging(
      `[mcp-registry] Loaded ${urls.size} official MCP URLs (${useBff ? 'bff' : 'legacy'})`,
    )
    logFeatureOk('mcp_registry_fetch')
    logEvent('tengu_mcp_registry_fetch', {
      source,
      success: true,
      url_count: urls.size,
      duration_ms: Date.now() - startedAt,
    })
  } catch (error) {
    logForDebugging(`Failed to fetch MCP registry: ${errorMessage(error)}`, {
      level: 'error',
    })
    logFeatureSad('mcp_registry_fetch', 'fetch_failed')
    logEvent('tengu_mcp_registry_fetch', {
      source,
      success: false,
      url_count: 0,
      duration_ms: Date.now() - startedAt,
    })
  }
}

/**
 * Returns true iff the given (already-normalized via getLoggingSafeMcpBaseUrl)
 * URL is in the official MCP registry. Undefined registry → false (fail-closed).
 */
export function isOfficialMcpUrl(normalizedUrl: string): boolean {
  return officialRegistryState.urls?.has(normalizedUrl) ?? false
}

export function resetOfficialMcpUrlsForTesting(): void {
  officialRegistryState.urls = undefined
}
