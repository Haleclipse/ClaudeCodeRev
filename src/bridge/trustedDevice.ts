import axios from 'axios'
import memoize from 'lodash-es/memoize.js'
import { hostname } from 'os'
import { getOauthConfig } from '../constants/oauth.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import {
  checkGate_CACHED_OR_BLOCKING,
  getFeatureValue_CACHED_MAY_BE_STALE,
} from '../services/analytics/growthbook.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import { isFirstPartyProvider } from '../utils/model/providers.js'
import { isEssentialTrafficOnly } from '../utils/privacyLevel.js'
import { getSecureStorage } from '../utils/secureStorage/index.js'
import { jsonStringify } from '../utils/slowOperations.js'

/**
 * Trusted device token source for bridge (remote-control) sessions.
 *
 * Bridge sessions have SecurityTier=ELEVATED on the server (CCR v2).
 * The server gates ConnectBridgeWorker on its own flag
 * (sessions_elevated_auth_enforcement in Anthropic Main); this CLI-side
 * flag controls whether the CLI sends X-Trusted-Device-Token at all.
 * Two flags so rollout can be staged: flip CLI-side first (headers
 * start flowing, server still no-ops), then flip server-side.
 *
 * Enrollment (POST /auth/trusted_devices) is gated server-side by
 * account_session.created_at < 10min. /login enrolls; after that
 * enrollTrustedDeviceIfNeeded enrolls lazily, and fetchRemoteCredentials
 * re-enrolls when an untrusted_device rejection keeps the same (or no) token.
 * Token is persistent (90d rolling expiry) and stored in keychain.
 *
 * See anthropics/anthropic#274559 (spec), #310375 (B1b tenant RPCs),
 * #295987 (B2 Python routes), #307150 (C1' CCR v2 gate).
 */

const TRUSTED_DEVICE_GATE = 'tengu_sessions_elevated_auth_enforcement'
const REQUIRE_TRUSTED_DEVICES_POLICY = 'require_trusted_devices'
const DISABLE_PROACTIVE_ENROLLMENT_KEY =
  'tengu_sessions_elevated_auth_disable_proactive_enrollment'
export const PROACTIVE_ENROLLMENT_DISABLED_MESSAGE =
  'Your organization requires Trusted Devices for Remote Control, but enrollment is temporarily disabled. Please try again later, or contact your administrator.'

export function isProactiveEnrollmentDisabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE(
    DISABLE_PROACTIVE_ENROLLMENT_KEY,
    false,
  )
}

// Lazy require of the policy limits module (not a static import).
function getPolicyLimitsModule(): typeof import('../services/policyLimits/index.js') {
  /* eslint-disable @typescript-eslint/no-require-imports */
  return require('../services/policyLimits/index.js') as typeof import('../services/policyLimits/index.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
}

/**
 * GrowthBook gate on, and the org's require_trusted_devices policy allowed
 * (isPolicyAllowed fails open when the policy is unknown or not loaded).
 */
export function isTrustedDeviceGateEnabled(): boolean {
  if (!getFeatureValue_CACHED_MAY_BE_STALE(TRUSTED_DEVICE_GATE, false)) {
    return false
  }
  return getPolicyLimitsModule().isPolicyAllowed(REQUIRE_TRUSTED_DEVICES_POLICY)
}

// Memoized (caches the promise) — secureStorage.readAsync() spawns a macOS
// `security` subprocess (~40ms).
// bridgeApi.ts calls this from getHeaders() on every poll/heartbeat/ack.
// Cache cleared after enrollment (below) and on logout (clearAuthRelatedCaches).
//
// Only the storage read is memoized — the GrowthBook gate is checked live so
// that a gate flip after GrowthBook refresh takes effect without a restart.
export const readStoredTrustedDeviceToken = memoize(
  async (): Promise<string | undefined> => {
    // Env var takes precedence for testing/canary.
    const envToken = process.env.CLAUDE_TRUSTED_DEVICE_TOKEN
    if (envToken) {
      return envToken
    }
    return (await getSecureStorage().readAsync())?.trustedDeviceToken
  },
)

export async function getTrustedDeviceToken(): Promise<string | undefined> {
  if (!isTrustedDeviceGateEnabled()) {
    return undefined
  }
  return readStoredTrustedDeviceToken()
}

/**
 * The trusted device gate is on (isTrustedDeviceGateEnabled) and
 * readStoredTrustedDeviceToken finds no token.
 */
export async function isTrustedDeviceUnenrolled(): Promise<boolean> {
  if (!isTrustedDeviceGateEnabled()) {
    return false
  }
  if (await readStoredTrustedDeviceToken()) {
    return false
  }
  return true
}

/**
 * Why Remote Control cannot start on an unenrolled device
 * (isTrustedDeviceUnenrolled). null otherwise.
 */
export async function getTrustedDeviceUnenrolledReason(): Promise<
  string | null
> {
  if (!(await isTrustedDeviceUnenrolled())) {
    return null
  }
  if (isProactiveEnrollmentDisabled()) {
    return PROACTIVE_ENROLLMENT_DISABLED_MESSAGE
  }
  return 'Your organization requires Trusted Devices for Remote Control, but this device is not enrolled. Please run `/login` in Claude Code to enroll this device.'
}

export function clearTrustedDeviceTokenCache(): void {
  readStoredTrustedDeviceToken.cache?.clear?.()
}

/**
 * Enroll with the existing OAuth token when this device is not enrolled
 * (isTrustedDeviceUnenrolled) and proactive enrollment is not disabled.
 */
export async function enrollTrustedDeviceIfNeeded(): Promise<void> {
  if (!(await isTrustedDeviceUnenrolled())) {
    return
  }
  if (isProactiveEnrollmentDisabled()) {
    return
  }
  logForDebugging(
    '[trusted-device] Not enrolled, attempting lazy enrollment with OAuth token',
  )
  await enrollTrustedDevice()
}

/**
 * Clear the stored trusted device token from secure storage and the memo cache.
 * Called before enrollTrustedDevice() during /login so a stale token from the
 * previous account isn't sent as X-Trusted-Device-Token while enrollment is
 * in-flight (enrollTrustedDevice is async — bridge API calls between login and
 * enrollment completion would otherwise still read the old cached token).
 * Runs whether or not the trusted-device gate is on. Without a first-party
 * claude.ai subscriber session, or with proactive enrollment disabled, it does
 * nothing and the stored token is kept.
 */
export function clearTrustedDeviceToken(): void {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { isClaudeAISubscriber } =
    require('../utils/auth.js') as typeof import('../utils/auth.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  if (!isFirstPartyProvider() || !isClaudeAISubscriber()) {
    return
  }
  if (isProactiveEnrollmentDisabled()) {
    return
  }
  readStoredTrustedDeviceToken.cache?.clear?.()
  void getSecureStorage()
    .mutate(data =>
      data.trustedDeviceToken
        ? { ...data, trustedDeviceToken: undefined }
        : data,
    )
    .catch(() => {
      // Best-effort — don't block login if storage is inaccessible
    })
}

/**
 * Enroll this device via POST /auth/trusted_devices and persist the token
 * to keychain. Best-effort — logs and returns on failure, so callers
 * (post-login hooks, the remote bridge retry) carry on and the login flow
 * isn't blocked.
 *
 * The server gates enrollment on account_session.created_at < 10min, so
 * /login calls this immediately. Lazy enrollment (enrollTrustedDeviceIfNeeded)
 * of an older session fails with 403 stale_session.
 */
export async function enrollTrustedDevice(): Promise<void> {
  // Lazy require — utils/auth.ts transitively pulls ~1300 modules
  // (config → file → permissions → sessionStorage → commands). Daemon callers
  // of getTrustedDeviceToken() don't need this; only enrollment callers (/login,
  // lazy enrollment via enrollTrustedDeviceIfNeeded, the remote bridge's
  // untrusted_device retry) do.
  /* eslint-disable @typescript-eslint/no-require-imports */
  const {
    isClaudeAISubscriber,
    getClaudeAIOAuthTokens,
    checkAndRefreshOAuthTokenIfNeeded,
  } = require('../utils/auth.js') as typeof import('../utils/auth.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  if (!isFirstPartyProvider() || !isClaudeAISubscriber()) {
    return
  }
  try {
    // checkGate_CACHED_OR_BLOCKING awaits any in-flight GrowthBook re-init
    // (triggered by refreshGrowthBookAfterAuthChange in login.tsx) before
    // reading the gate, so we get the post-refresh value.
    if (!(await checkGate_CACHED_OR_BLOCKING(TRUSTED_DEVICE_GATE))) {
      logForDebugging(
        `[trusted-device] Gate ${TRUSTED_DEVICE_GATE} is off, skipping enrollment`,
      )
      return
    }
    if (isProactiveEnrollmentDisabled()) {
      logForDebugging(
        `[trusted-device] Proactive enrollment disabled via ${DISABLE_PROACTIVE_ENROLLMENT_KEY}, skipping`,
      )
      return
    }
    // If CLAUDE_TRUSTED_DEVICE_TOKEN is set (e.g. by an enterprise wrapper),
    // skip enrollment — the env var takes precedence in readStoredTrustedDeviceToken() so
    // any enrolled token would be shadowed and never used.
    if (process.env.CLAUDE_TRUSTED_DEVICE_TOKEN) {
      logForDebugging(
        '[trusted-device] CLAUDE_TRUSTED_DEVICE_TOKEN env var is set, skipping enrollment (env var takes precedence)',
      )
      return
    }
    const policyLimits = getPolicyLimitsModule()
    await policyLimits.waitForPolicyLimitsToLoad()
    if (!policyLimits.isPolicyAllowed(REQUIRE_TRUSTED_DEVICES_POLICY)) {
      logForDebugging(
        `[trusted-device] Org has not enabled ${REQUIRE_TRUSTED_DEVICES_POLICY}, skipping enrollment`,
      )
      return
    }
    if (isEssentialTrafficOnly()) {
      logForDebugging(
        '[trusted-device] Essential traffic only, skipping enrollment',
      )
      return
    }
    await checkAndRefreshOAuthTokenIfNeeded()
    const accessToken = getClaudeAIOAuthTokens()?.accessToken
    if (!accessToken) {
      logForDebugging('[trusted-device] No OAuth token, skipping enrollment')
      return
    }
    // Always re-enroll on /login — the existing token may belong to a
    // different account (account-switch without /logout). Skipping enrollment
    // would send the old account's token on the new account's bridge calls.

    const baseUrl = getOauthConfig().BASE_API_URL
    let response
    try {
      response = await axios.post<{
        device_token?: string
        device_id?: string
      }>(
        `${baseUrl}/api/auth/trusted_devices`,
        { display_name: `Claude Code on ${hostname()} · ${process.platform}` },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          timeout: 10_000,
          validateStatus: s => s < 500,
        },
      )
    } catch (err: unknown) {
      logForDebugging(
        `[trusted-device] Enrollment request failed: ${errorMessage(err)}`,
      )
      logFeatureBad('bridge_trusted_device_enroll', 'request_failed')
      return
    }

    if (response.status !== 200 && response.status !== 201) {
      logForDebugging(
        `[trusted-device] Enrollment failed ${response.status}: ${jsonStringify(response.data).slice(0, 200)}`,
      )
      logFeatureBad('bridge_trusted_device_enroll', 'http_error')
      return
    }

    const token = response.data?.device_token
    if (!token || typeof token !== 'string') {
      logForDebugging(
        '[trusted-device] Enrollment response missing device_token field',
      )
      logFeatureBad('bridge_trusted_device_enroll', 'missing_token')
      return
    }

    try {
      const result = await getSecureStorage().mutate(storageData => ({
        ...storageData,
        trustedDeviceToken: token,
      }))
      if (!result.success) {
        logForDebugging(
          `[trusted-device] Failed to persist token: ${result.warning ?? 'unknown'}`,
        )
        logFeatureBad('bridge_trusted_device_enroll', 'storage_failed')
        return
      }
      readStoredTrustedDeviceToken.cache?.clear?.()
      logForDebugging(
        `[trusted-device] Enrolled device_id=${response.data.device_id ?? 'unknown'}`,
      )
      logFeatureOk('bridge_trusted_device_enroll')
    } catch (err: unknown) {
      logForDebugging(
        `[trusted-device] Storage write failed: ${errorMessage(err)}`,
      )
      logFeatureBad('bridge_trusted_device_enroll', 'storage_failed')
    }
  } catch (err: unknown) {
    logForDebugging(`[trusted-device] Enrollment error: ${errorMessage(err)}`)
    logFeatureBad('bridge_trusted_device_enroll', 'unexpected_error')
  }
}
