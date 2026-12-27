/**
 * Policy Limits Service
 *
 * Fetches organization-level policy restrictions from the API and uses them
 * to disable CLI features. Follows the same patterns as remote managed settings
 * (fail open, ETag caching, background polling, retry logic).
 *
 * Eligibility:
 * - Console users (API key): All eligible
 * - OAuth users (Claude.ai): Only Team and Enterprise/C4E subscribers are eligible
 * - API fails open (non-blocking) - if fetch fails, continues without restrictions
 * - API returns empty restrictions for users without policy limits
 */

import axios from 'axios'
import { createHash } from 'crypto'
import { readFileSync as fsReadFileSync } from 'fs'
import { unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import {
  CLAUDE_AI_INFERENCE_SCOPE,
  getOauthConfig,
  OAUTH_BETA_HEADER,
} from '../../constants/oauth.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getAnthropicApiKeyWithSource,
  getClaudeAIOAuthTokens,
} from '../../utils/auth.js'
import { registerCleanup } from '../../utils/cleanupRegistry.js'
import { logForDebugging } from '../../utils/debug.js'
import { createDisposableInterval } from '../../utils/disposableInterval.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { classifyAxiosError } from '../../utils/errors.js'
import { safeParseJSON } from '../../utils/json.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
} from '../../utils/model/providers.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { sleep } from '../../utils/sleep.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { getClaudeCodeUserAgent } from '../../utils/userAgent.js'
import { isFeedbackSurveyForOtelEnabled } from '../analytics/config.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import { getRetryDelay } from '../api/withRetry.js'
import {
  EMPTY_POLICY_LIMITS_RESPONSE,
  type PolicyLimitsFetchResult,
  type PolicyLimitsResponse,
  PolicyLimitsResponseSchema,
} from './types.js'

// Constants
const CACHE_FILENAME = 'policy-limits.json'
const FETCH_TIMEOUT_MS = 10000 // 10 seconds
const DEFAULT_MAX_RETRIES = 5
const POLLING_INTERVAL_MS = 60 * 60 * 1000 // 1 hour

// Background polling state
let pollingIntervalId: Disposable | null = null
let cleanupRegistered = false

// Promise that resolves when initial policy limits loading completes
let loadingCompletePromise: Promise<void> | null = null
let loadingCompleteResolve: (() => void) | null = null
let loadingTimeoutId: ReturnType<typeof setTimeout> | null = null

// Timeout for the loading promise to prevent deadlocks
const LOADING_PROMISE_TIMEOUT_MS = 30000 // 30 seconds

// Session-level cache for the policy limits response
let sessionCache: PolicyLimitsResponse | null = null

/**
 * Reset module-level state: stop polling, clear the session cache, resolve
 * any pending waiters, and clear the loading timeout.
 */
function resetPolicyLimitsState(): void {
  stopBackgroundPolling()
  sessionCache = null
  loadingCompleteResolve?.()
  loadingCompletePromise = null
  loadingCompleteResolve = null
  if (loadingTimeoutId !== null) {
    clearTimeout(loadingTimeoutId)
    loadingTimeoutId = null
  }
}

/**
 * Test-only sync reset. clearPolicyLimitsCache() does file I/O and is too
 * expensive for preload beforeEach; this only clears the module-level
 * singleton so downstream tests in the same shard see a clean slate.
 */
export function _resetPolicyLimitsForTesting(): void {
  resetPolicyLimitsState()
}

/**
 * Initialize the loading promise for policy limits
 * This should be called early (e.g., in init.ts) to allow other systems
 * to await policy limits loading even if loadPolicyLimits() hasn't been called yet.
 *
 * Only creates the promise if the user is eligible for policy limits.
 * Includes a timeout to prevent deadlocks if loadPolicyLimits() is never called.
 */
export function initializePolicyLimitsLoadingPromise(): void {
  if (loadingCompletePromise) {
    return
  }

  if (isPolicyLimitsEligible()) {
    loadingCompletePromise = new Promise(resolve => {
      loadingCompleteResolve = resolve

      // Only resolve if this promise's resolver is still the current one
      loadingTimeoutId = setTimeout(
        (ownResolve: () => void) => {
          if (loadingCompleteResolve === ownResolve) {
            logForDebugging(
              'Policy limits: Loading promise timed out, resolving anyway',
            )
            loadingCompleteResolve()
            loadingCompleteResolve = null
          }
        },
        LOADING_PROMISE_TIMEOUT_MS,
        resolve,
      )
    })
  }
}

/**
 * Get the path to the policy limits cache file
 */
function getCachePath(): string {
  return join(getClaudeConfigHomeDir(), CACHE_FILENAME)
}

/**
 * Get the policy limits API endpoint
 */
function getPolicyLimitsEndpoint(): string {
  return `${getOauthConfig().BASE_API_URL}/api/claude_code/policy_limits`
}

/**
 * Recursively sort all keys in an object for consistent hashing
 */
function sortKeysDeep(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    return obj.map(sortKeysDeep)
  }
  if (obj !== null && typeof obj === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      sorted[key] = sortKeysDeep(value)
    }
    return sorted
  }
  return obj
}

/**
 * Compute a checksum from the response content for HTTP caching
 */
function computeChecksum(response: PolicyLimitsResponse): string {
  const sorted = sortKeysDeep(response)
  const normalized = jsonStringify(sorted)
  const hash = createHash('sha256').update(normalized).digest('hex')
  return `sha256:${hash}`
}

/**
 * Check if the current user is eligible for policy limits.
 *
 * IMPORTANT: This function must NOT call getSettings() or any function that calls
 * getSettings() to avoid circular dependencies during settings loading.
 */
export function isPolicyLimitsEligible(): boolean {
  // 3p provider users should not hit the policy limits endpoint
  if (getAPIProvider() !== 'firstParty') {
    return false
  }

  // Custom base URL users should not hit the policy limits endpoint
  if (!isFirstPartyAnthropicBaseUrl()) {
    return false
  }

  // Console users (API key) are eligible if we can get the actual key
  try {
    const { key: apiKey } = getAnthropicApiKeyWithSource({
      skipRetrievingKeyFromApiKeyHelper: true,
    })
    if (apiKey) {
      return true
    }
  } catch {
    // No API key available - continue to check OAuth
  }

  // For OAuth users, check if they have Claude.ai tokens
  const tokens = getClaudeAIOAuthTokens()
  if (!tokens?.accessToken) {
    return false
  }

  // Must have Claude.ai inference scope
  if (!tokens.scopes?.includes(CLAUDE_AI_INFERENCE_SCOPE)) {
    return false
  }

  // With tengu_slate_kestrel on, an unknown subscription type is eligible too
  if (
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_slate_kestrel', false) &&
    tokens.subscriptionType === null
  ) {
    return true
  }

  // Only Team and Enterprise OAuth users are eligible — these orgs have
  // admin-configurable policy restrictions (e.g. allow_remote_sessions)
  if (
    tokens.subscriptionType !== 'enterprise' &&
    tokens.subscriptionType !== 'team'
  ) {
    return false
  }

  return true
}

/**
 * Wait for the initial policy limits loading to complete
 * Returns immediately if user is not eligible or loading has already completed
 */
export async function waitForPolicyLimitsToLoad(): Promise<void> {
  if (loadingCompletePromise) {
    await loadingCompletePromise
  }
}

/**
 * Get auth headers for policy limits without calling getSettings()
 * Supports both API key and OAuth authentication
 */
function getAuthHeaders(): {
  headers: Record<string, string>
  error?: string
} {
  // Try API key first (for Console users)
  try {
    const { key: apiKey } = getAnthropicApiKeyWithSource({
      skipRetrievingKeyFromApiKeyHelper: true,
    })
    if (apiKey) {
      return {
        headers: {
          'x-api-key': apiKey,
        },
      }
    }
  } catch {
    // No API key available - continue to check OAuth
  }

  // Fall back to OAuth tokens (for Claude.ai users)
  const oauthTokens = getClaudeAIOAuthTokens()
  if (oauthTokens?.accessToken) {
    return {
      headers: {
        Authorization: `Bearer ${oauthTokens.accessToken}`,
        'anthropic-beta': OAUTH_BETA_HEADER,
      },
    }
  }

  return {
    headers: {},
    error: 'No authentication available',
  }
}

/**
 * Fetch policy limits with retry logic and exponential backoff
 */
async function fetchWithRetry(
  cachedChecksum?: string,
): Promise<PolicyLimitsFetchResult> {
  let lastResult: PolicyLimitsFetchResult | null = null

  for (let attempt = 1; attempt <= DEFAULT_MAX_RETRIES + 1; attempt++) {
    lastResult = await fetchPolicyLimits(cachedChecksum)
    lastResult.attempts = attempt

    if (lastResult.success) {
      return lastResult
    }

    if (lastResult.skipRetry) {
      return lastResult
    }

    if (attempt > DEFAULT_MAX_RETRIES) {
      return lastResult
    }

    const delayMs = getRetryDelay(attempt)
    logForDebugging(
      `Policy limits: Retry ${attempt}/${DEFAULT_MAX_RETRIES} after ${delayMs}ms`,
    )
    await sleep(delayMs)
  }

  return lastResult!
}

/**
 * Fetch policy limits (single attempt, no retries)
 */
async function fetchPolicyLimits(
  cachedChecksum?: string,
): Promise<PolicyLimitsFetchResult> {
  try {
    await checkAndRefreshOAuthTokenIfNeeded()

    const authHeaders = getAuthHeaders()
    if (authHeaders.error) {
      return {
        success: false,
        error: 'Authentication required for policy limits',
        errorCode: 'auth_failed',
        skipRetry: true,
      }
    }

    const endpoint = getPolicyLimitsEndpoint()
    const headers: Record<string, string> = {
      ...authHeaders.headers,
      'User-Agent': getClaudeCodeUserAgent(),
    }

    if (cachedChecksum) {
      headers['If-None-Match'] = `"${cachedChecksum}"`
    }

    const response = await axios.get(endpoint, {
      headers,
      timeout: FETCH_TIMEOUT_MS,
      validateStatus: status =>
        status === 200 || status === 304 || status === 404,
    })

    // Handle 304 Not Modified - cached version is still valid
    if (response.status === 304) {
      logForDebugging('Policy limits: Using cached restrictions (304)')
      return {
        success: true,
        response: null, // Signal that cache is valid
        etag: cachedChecksum,
      }
    }

    // Handle 404 Not Found - no policy limits exist or feature not enabled
    if (response.status === 404) {
      logForDebugging('Policy limits: No restrictions found (404)')
      return {
        success: true,
        response: EMPTY_POLICY_LIMITS_RESPONSE,
        etag: undefined,
      }
    }

    const parsed = PolicyLimitsResponseSchema().safeParse(response.data)
    if (!parsed.success) {
      logForDebugging(
        `Policy limits: Invalid response format - ${parsed.error.message}`,
      )
      return {
        success: false,
        error: 'Invalid policy limits format',
        errorCode: 'parse_failed',
      }
    }

    logForDebugging('Policy limits: Fetched successfully')
    return {
      success: true,
      response: parsed.data,
    }
  } catch (error) {
    // 404 is handled above via validateStatus, so it won't reach here
    const { kind, message } = classifyAxiosError(error)
    switch (kind) {
      case 'auth':
        return {
          success: false,
          error: 'Not authorized for policy limits',
          errorCode: 'auth_failed',
          skipRetry: true,
        }
      case 'timeout':
        return {
          success: false,
          error: 'Policy limits request timeout',
          errorCode: 'timeout',
        }
      case 'network':
        return {
          success: false,
          error: 'Cannot connect to server',
          errorCode: 'network_error',
        }
      default:
        return { success: false, error: message, errorCode: 'request_failed' }
    }
  }
}

/**
 * Load the cached response from the cache file
 */
// sync IO: called from sync context (getRestrictionsFromCache -> isPolicyAllowed)
function loadCachedRestrictions(): PolicyLimitsResponse | null {
  try {
    const content = fsReadFileSync(getCachePath(), 'utf-8')
    const data = safeParseJSON(content, false)
    const parsed = PolicyLimitsResponseSchema().safeParse(data)
    if (!parsed.success) {
      return null
    }

    return parsed.data
  } catch {
    return null
  }
}

/**
 * Save the response to the cache file
 */
async function saveCachedRestrictions(
  response: PolicyLimitsResponse,
): Promise<void> {
  try {
    const path = getCachePath()
    await writeFile(path, jsonStringify(response, null, 2), {
      encoding: 'utf-8',
      mode: 0o600,
    })
    logForDebugging(`Policy limits: Saved to ${path}`)
  } catch (error) {
    logForDebugging(
      `Policy limits: Failed to save - ${error instanceof Error ? error.message : 'unknown error'}`,
    )
  }
}

/**
 * Fetch and load policy limits with file caching
 * Fails open - returns null if fetch fails and no cache exists
 */
async function fetchAndLoadPolicyLimits(
  featureName: string,
): Promise<PolicyLimitsResponse | null> {
  if (!isPolicyLimitsEligible()) {
    return null
  }

  const cachedResponse = loadCachedRestrictions()

  const cachedChecksum = cachedResponse
    ? computeChecksum(cachedResponse)
    : undefined

  let authType: 'api_key' | 'oauth'
  try {
    authType = getAnthropicApiKeyWithSource({
      skipRetrievingKeyFromApiKeyHelper: true,
    }).key
      ? 'api_key'
      : 'oauth'
  } catch {
    authType = 'oauth'
  }
  const startTime = Date.now()

  try {
    const result = await fetchWithRetry(cachedChecksum)
    logEvent('tengu_policy_limits_fetch', {
      duration_ms: Date.now() - startTime,
      success: result.success,
      had_cache: cachedResponse !== null,
      attempts: result.attempts,
      is_load: featureName === 'policy_limits_load',
      auth_type:
        authType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      error_code:
        result.errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })

    if (!result.success) {
      if (cachedResponse) {
        logForDebugging('Policy limits: Using stale cache after fetch failure')
        sessionCache = cachedResponse
        logFeatureSad(featureName, 'stale_cache_used')
        return cachedResponse
      }
      logFeatureBad(featureName, result.errorCode ?? 'request_failed')
      return null
    }

    // Handle 304 Not Modified
    if (result.response === null && cachedResponse) {
      logForDebugging('Policy limits: Cache still valid (304 Not Modified)')
      sessionCache = cachedResponse
      logFeatureOk(featureName)
      return cachedResponse
    }

    // Responses without restrictions are cached too
    const response = result.response ?? EMPTY_POLICY_LIMITS_RESPONSE
    sessionCache = response
    await saveCachedRestrictions(response)
    logForDebugging(
      Object.keys(response.restrictions).length > 0
        ? 'Policy limits: Applied new restrictions successfully'
        : 'Policy limits: No restrictions (cached empty)',
    )
    logFeatureOk(featureName)
    return response
  } catch {
    if (cachedResponse) {
      logForDebugging('Policy limits: Using stale cache after error')
      sessionCache = cachedResponse
      logFeatureSad(featureName, 'stale_cache_used')
      return cachedResponse
    }
    logFeatureBad(featureName, 'unexpected_error')
    return null
  }
}

/**
 * Policies that default to denied when the policy cache is unavailable and
 * the account is eligible for policy limits or essential-traffic-only mode is
 * active. Without this, a cache miss or network timeout would silently
 * re-enable these features for HIPAA orgs.
 */
const ESSENTIAL_TRAFFIC_DENY_ON_MISS = new Set(['allow_product_feedback'])

/**
 * Check if a specific policy is allowed
 * Returns true if the policy is unknown, unavailable, or explicitly allowed (fail open).
 * Exception: policies in ESSENTIAL_TRAFFIC_DENY_ON_MISS fail closed when the
 * cache is unavailable and the account is eligible for policy limits or
 * essential-traffic-only mode is active. The essential-traffic case does not
 * apply to allow_product_feedback when the survey is enabled for OTEL.
 */
export function isPolicyAllowed(policy: string): boolean {
  const restrictions = getRestrictions()
  if (!restrictions) {
    if (
      ESSENTIAL_TRAFFIC_DENY_ON_MISS.has(policy) &&
      (isPolicyLimitsEligible() ||
        (isEssentialTrafficOnly() &&
          !(
            policy === 'allow_product_feedback' &&
            isFeedbackSurveyForOtelEnabled()
          )))
    ) {
      return false
    }
    return true // fail open
  }
  const restriction = restrictions[policy]
  if (!restriction) {
    return true // unknown policy = allowed
  }
  return restriction.allowed
}

/**
 * Unlike isPolicyAllowed, true only when the cached restrictions say so.
 */
export function isPolicyEnforced(policy: string): boolean {
  return getRestrictions()?.[policy]?.allowed === true
}

export function hasComplianceTaint(taint: string): boolean {
  return (
    getRestrictionsFromCache()?.compliance_taints.includes(taint) === true
  )
}

export function getComplianceTaints(): string[] {
  return getRestrictionsFromCache()?.compliance_taints ?? []
}

/**
 * Get the policy limits response synchronously from session cache or file
 */
function getRestrictionsFromCache(): PolicyLimitsResponse | null {
  if (!isPolicyLimitsEligible()) {
    return null
  }

  if (sessionCache) {
    return sessionCache
  }

  const cachedResponse = loadCachedRestrictions()
  if (cachedResponse) {
    sessionCache = cachedResponse
    return cachedResponse
  }

  return null
}

/** The restrictions of the cached response. */
function getRestrictions(): PolicyLimitsResponse['restrictions'] | null {
  return getRestrictionsFromCache()?.restrictions ?? null
}

// Starts the initial load if none has started and the user is eligible
export function maybeLoadPolicyLimitsAfterGrowthBookInit(): void {
  if (loadingCompletePromise !== null || !isPolicyLimitsEligible()) return
  void loadPolicyLimits()
}

/**
 * Load policy limits during CLI initialization
 * Fails open - if fetch fails, continues without restrictions
 * Also starts background polling to pick up changes mid-session
 */
export async function loadPolicyLimits(): Promise<void> {
  if (isPolicyLimitsEligible() && !loadingCompletePromise) {
    loadingCompletePromise = new Promise(resolve => {
      loadingCompleteResolve = resolve
    })
  }

  const resolveLoading = loadingCompleteResolve

  try {
    await fetchAndLoadPolicyLimits('policy_limits_load')

    if (isPolicyLimitsEligible()) {
      startBackgroundPolling()
    }
  } finally {
    if (resolveLoading) {
      resolveLoading()
      // Clear the resolver and timeout only if they still belong to this load
      if (loadingCompleteResolve === resolveLoading) {
        loadingCompleteResolve = null
        if (loadingTimeoutId) {
          clearTimeout(loadingTimeoutId)
          loadingTimeoutId = null
        }
      }
    }
  }
}

/**
 * Refresh policy limits asynchronously (for auth state changes)
 * Used when login occurs
 */
export async function refreshPolicyLimits(): Promise<void> {
  resetPolicyLimitsState()
  initializePolicyLimitsLoadingPromise()

  if (!isPolicyLimitsEligible()) {
    return
  }

  try {
    await unlink(getCachePath())
  } catch {
    // Ignore errors (including ENOENT when file doesn't exist)
  }

  await loadPolicyLimits()
  logForDebugging('Policy limits: Refreshed after auth change')
}

/**
 * Clear all policy limits (session, persistent, and stop polling)
 */
export async function clearPolicyLimitsCache(): Promise<void> {
  resetPolicyLimitsState()

  try {
    await unlink(getCachePath())
  } catch {
    // Ignore errors (including ENOENT when file doesn't exist)
  }
}

/**
 * Background polling callback
 */
async function pollPolicyLimits(): Promise<void> {
  if (!isPolicyLimitsEligible()) {
    return
  }

  const previousCache = sessionCache ? jsonStringify(sessionCache) : null

  try {
    await fetchAndLoadPolicyLimits('policy_limits_poll')

    const newCache = sessionCache ? jsonStringify(sessionCache) : null
    if (newCache !== previousCache) {
      logForDebugging('Policy limits: Changed during background poll')
    }
  } catch {
    // Don't fail closed for background polling
  }
}

/**
 * Start background polling for policy limits
 */
export function startBackgroundPolling(): void {
  if (pollingIntervalId !== null) {
    return
  }

  if (!isPolicyLimitsEligible()) {
    return
  }

  pollingIntervalId = createDisposableInterval(
    () => void pollPolicyLimits(),
    POLLING_INTERVAL_MS,
    { unref: true },
  )

  if (!cleanupRegistered) {
    cleanupRegistered = true
    registerCleanup(stopBackgroundPolling)
  }
}

/**
 * Stop background polling for policy limits
 */
export function stopBackgroundPolling(): void {
  pollingIntervalId?.[Symbol.dispose]()
  pollingIntervalId = null
}
