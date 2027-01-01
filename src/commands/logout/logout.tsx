import * as React from 'react'
import { setGatewayAuth, setOauthTokenFromFd } from '../../bootstrap/state.js'
import { clearTrustedDeviceTokenCache } from '../../bridge/trustedDevice.js'
import { getUserContext } from '../../context.js'
import { Text } from '../../ink.js'
import { logFeatureOk } from '../../services/analytics/featureHealth.js'
import { refreshGrowthBookAfterAuthChange } from '../../services/analytics/growthbook.js'
import {
  getGroveNoticeConfig,
  getGroveSettings,
} from '../../services/api/grove.js'
import { clearPolicyLimitsCache } from '../../services/policyLimits/index.js'
// flushTelemetry is loaded lazily to avoid pulling in ~1.1MB of OpenTelemetry at startup
import { clearRemoteManagedSettingsCache } from '../../services/remoteManagedSettings/index.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import {
  getClaudeAIOAuthTokens,
  getClaudeAIOAuthTokensAsync,
  removeApiKey,
} from '../../utils/auth.js'
import { clearBetasCaches } from '../../utils/betas.js'
import { isBgSession } from '../../utils/concurrentSessions.js'
import { saveGlobalConfig } from '../../utils/config.js'
import { gracefulShutdownSync } from '../../utils/gracefulShutdown.js'
import { getSecureStorage } from '../../utils/secureStorage/index.js'
import { logAuthEvent } from '../../utils/telemetry/events.js'
import { clearToolSchemaCache } from '../../utils/toolSchemaCache.js'
import { resetUserCache } from '../../utils/user.js'

export async function performLogout({
  clearOnboarding = false,
  preserveInProcessTokens = false,
}): Promise<void> {
  // Flush telemetry BEFORE clearing credentials to prevent org data leakage
  const { flushTelemetry } = await import(
    '../../utils/telemetry/instrumentation.js'
  )
  await flushTelemetry()

  // Background sessions share stored credentials with other sessions: only
  // this process's caches are cleared
  if (isBgSession()) {
    await clearAuthRelatedCaches()
    return
  }

  // Tokens injected into this process at launch
  if (!preserveInProcessTokens) {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    setOauthTokenFromFd(null)
  }

  await removeApiKey()

  // Wipe all secure storage data on logout
  const secureStorage = getSecureStorage()
  await secureStorage.delete()
  setGatewayAuth(null)

  await clearAuthRelatedCaches()
  saveGlobalConfig(current => {
    const updated = { ...current }
    if (clearOnboarding) {
      updated.hasCompletedOnboarding = false
      updated.subscriptionNoticeCount = 0
      updated.hasAvailableSubscription = false
      if (updated.customApiKeyResponses?.approved) {
        updated.customApiKeyResponses = {
          ...updated.customApiKeyResponses,
          approved: [],
        }
      }
      const noticeId = 'subscription-switch'
      if (updated.seenNotifications?.[noticeId] !== undefined) {
        const { [noticeId]: _, ...seenNotifications } = updated.seenNotifications
        updated.seenNotifications = seenNotifications
      }
    }
    updated.oauthAccount = undefined
    return updated
  })
  logFeatureOk('oauth_logout')
}

// clearing anything memoized that must be invalidated when user/session/auth changes
export async function clearAuthRelatedCaches(): Promise<void> {
  // Clear the OAuth token cache
  getClaudeAIOAuthTokens.cache?.clear?.()
  getClaudeAIOAuthTokensAsync.cache?.clear?.()
  clearTrustedDeviceTokenCache()
  clearBetasCaches()
  clearToolSchemaCache()

  // Clear user data cache BEFORE GrowthBook refresh so it picks up fresh credentials
  resetUserCache()
  getUserContext.cache.clear?.()
  refreshGrowthBookAfterAuthChange()

  // Clear Grove config cache
  getGroveNoticeConfig.cache?.clear?.()
  getGroveSettings.cache?.clear?.()

  // Clear remotely managed settings cache
  await clearRemoteManagedSettingsCache()

  // Clear policy limits cache
  await clearPolicyLimitsCache()
}

export async function call(
  onDone: LocalJSXCommandOnDone,
): Promise<React.ReactNode> {
  const isBackgroundSession = isBgSession()
  if (!isBackgroundSession) {
    logAuthEvent({ action: 'logout', success: true, authMethod: 'oauth' })
  }
  await performLogout({ clearOnboarding: true })
  if (isBackgroundSession) {
    onDone(
      'This background session shares credentials with other sessions; /logout here has no effect. Run /logout from your main terminal to sign out.',
      { display: 'system' },
    )
    return null
  }

  const message = (
    <Text>Successfully logged out from your Anthropic account.</Text>
  )

  setTimeout(() => {
    gracefulShutdownSync(0, 'logout')
  }, 200)

  return message
}
