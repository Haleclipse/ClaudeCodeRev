import axios from 'axios'
import { getOauthConfig, OAUTH_BETA_HEADER } from '../constants/oauth.js'
import { createStore } from '../state/store.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getClaudeAIOAuthTokens,
  isClaudeAISubscriber,
} from '../utils/auth.js'
import { type GlobalConfig, getGlobalConfig } from '../utils/config.js'
import { logForDiagnosticsNoPII } from '../utils/diagLogs.js'
import { classifyAxiosError } from '../utils/errors.js'
import { isFirstPartyProvider } from '../utils/model/providers.js'
import { isEssentialTrafficOnly } from '../utils/privacyLevel.js'
import {
  getInitialSettings,
  updateSettingsForSource,
} from '../utils/settings/settings.js'
import { createSignal } from '../utils/signal.js'
import { getClaudeCodeUserAgent } from '../utils/userAgent.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from './analytics/featureHealth.js'
import { logEvent } from './analytics/index.js'

const REQUEST_TIMEOUT_MS = 10_000

type FeaturePreference = {
  bogosort?: { enable_push: boolean }
  code_requires_action?: { enable_push: boolean }
}

type PushReachability = {
  has_active_channel: boolean
  platforms: unknown[]
}

type NotificationPreferencesResponse = {
  preferences: { feature_preference?: FeaturePreference }
  push_reachability?: PushReachability | null
}

const pushReachabilityStore = createStore<PushReachability | null | undefined>(
  undefined,
)
const preferencesHydrated = createSignal()

export const getPushReachability = pushReachabilityStore.getState
export const subscribeToPushReachability = pushReachabilityStore.subscribe
export const subscribeToPreferencesHydrated = preferencesHydrated.subscribe

/** The push preferences: the settings values, else the global config ones. */
function getNotifPreferences(): Pick<
  GlobalConfig,
  'agentPushNotifEnabled' | 'inputNeededNotifEnabled'
> {
  const settings = getInitialSettings()
  const config = getGlobalConfig()
  return {
    agentPushNotifEnabled:
      settings.agentPushNotifEnabled ?? config.agentPushNotifEnabled,
    inputNeededNotifEnabled:
      settings.inputNeededNotifEnabled ?? config.inputNeededNotifEnabled,
  }
}

function getPreferencesUrl(): string {
  return `${getOauthConfig().BASE_API_URL}/api/claude_code/notification/preferences`
}

function getAuthHeaders(): Record<string, string> | null {
  if (!isFirstPartyProvider() || !isClaudeAISubscriber()) return null
  if (isEssentialTrafficOnly()) return null
  const tokens = getClaudeAIOAuthTokens()
  if (!tokens?.accessToken) return null
  return {
    Authorization: `Bearer ${tokens.accessToken}`,
    'anthropic-beta': OAUTH_BETA_HEADER,
    'User-Agent': getClaudeCodeUserAgent(),
  }
}

async function fetchPreferences(): Promise<NotificationPreferencesResponse | null> {
  if (!isFirstPartyProvider() || !isClaudeAISubscriber()) return null
  try {
    await checkAndRefreshOAuthTokenIfNeeded()
    const headers = getAuthHeaders()
    if (!headers) return null
    return (
      await axios.get<NotificationPreferencesResponse>(getPreferencesUrl(), {
        headers,
        timeout: REQUEST_TIMEOUT_MS,
      })
    ).data
  } catch (error) {
    const { kind } = classifyAxiosError(error)
    logForDiagnosticsNoPII('warn', 'notif_prefs_fetch_failed', { kind })
    return null
  }
}

async function patchPreferences(body: {
  preferences: { feature_preference: FeaturePreference }
}): Promise<void> {
  if (!isFirstPartyProvider() || !isClaudeAISubscriber()) return
  try {
    await checkAndRefreshOAuthTokenIfNeeded()
    const headers = getAuthHeaders()
    if (!headers) {
      logFeatureSad('notif_prefs_patch', 'no_auth')
      return
    }
    await axios.patch(getPreferencesUrl(), body, {
      headers,
      timeout: REQUEST_TIMEOUT_MS,
    })
    logForDiagnosticsNoPII('info', 'notif_prefs_patch_ok', {})
    logFeatureOk('notif_prefs_patch')
  } catch (error) {
    const { kind } = classifyAxiosError(error)
    logForDiagnosticsNoPII('warn', 'notif_prefs_patch_failed', { kind })
    logFeatureBad('notif_prefs_patch', 'http_error')
  }
}

export function syncPreferencesToServer(): void {
  const config = getNotifPreferences()
  const featurePreference: FeaturePreference = {}
  if (typeof config.agentPushNotifEnabled === 'boolean') {
    featurePreference.bogosort = { enable_push: config.agentPushNotifEnabled }
  }
  if (typeof config.inputNeededNotifEnabled === 'boolean') {
    featurePreference.code_requires_action = {
      enable_push: config.inputNeededNotifEnabled,
    }
  }
  if (Object.keys(featurePreference).length === 0) return
  patchPreferences({
    preferences: { feature_preference: featurePreference },
  })
}

export function restorePreferencesOnServer(
  config: Pick<GlobalConfig, 'agentPushNotifEnabled' | 'inputNeededNotifEnabled'>,
): void {
  const featurePreference: FeaturePreference = {}
  if (typeof config.agentPushNotifEnabled === 'boolean') {
    featurePreference.bogosort = { enable_push: config.agentPushNotifEnabled }
  }
  if (typeof config.inputNeededNotifEnabled === 'boolean') {
    featurePreference.code_requires_action = {
      enable_push: config.inputNeededNotifEnabled,
    }
  }
  if (Object.keys(featurePreference).length === 0) return
  patchPreferences({
    preferences: { feature_preference: featurePreference },
  })
}

export async function hydratePreferencesFromServer(): Promise<void> {
  if (getAuthHeaders() === null) {
    logFeatureSad('notif_prefs_hydrate', 'no_auth')
    pushReachabilityStore.setState(() => null)
    logForDiagnosticsNoPII('info', 'notif_prefs_hydrate_skipped', {
      reason: 'no_auth',
    })
    return
  }
  const response = await fetchPreferences()
  if (!response) {
    logFeatureBad('notif_prefs_hydrate', 'fetch_failed')
    pushReachabilityStore.setState(() => null)
    logForDiagnosticsNoPII('info', 'notif_prefs_hydrate_skipped', {
      reason: 'fetch_failed',
    })
    return
  }
  const reachability = response.push_reachability ?? null
  pushReachabilityStore.setState(() => reachability)
  if (reachability) {
    logEvent('tengu_push_reachability', {
      has_active_channel: reachability.has_active_channel,
      platform_count: reachability.platforms.length,
    })
  }
  const featurePreference = response.preferences.feature_preference
  const serverAgentPush = featurePreference?.bogosort?.enable_push
  const serverInputNeeded = featurePreference?.code_requires_action?.enable_push
  const current = getNotifPreferences()
  const seeded: Pick<
    GlobalConfig,
    'agentPushNotifEnabled' | 'inputNeededNotifEnabled'
  > = {}
  if (
    current.agentPushNotifEnabled === undefined &&
    typeof serverAgentPush === 'boolean'
  ) {
    seeded.agentPushNotifEnabled = serverAgentPush
  }
  if (
    current.inputNeededNotifEnabled === undefined &&
    typeof serverInputNeeded === 'boolean'
  ) {
    seeded.inputNeededNotifEnabled = serverInputNeeded
  }
  logForDiagnosticsNoPII('info', 'notif_prefs_hydrate_result', {
    has_active_channel: reachability?.has_active_channel,
    server_bogosort: serverAgentPush,
    server_code_requires_action: serverInputNeeded,
    seeded: Object.keys(seeded).length > 0,
  })
  if (Object.keys(seeded).length === 0) {
    logFeatureOk('notif_prefs_hydrate')
    return
  }
  updateSettingsForSource('userSettings', seeded)
  preferencesHydrated.emit()
  logFeatureOk('notif_prefs_hydrate')
}
