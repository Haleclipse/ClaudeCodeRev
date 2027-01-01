import { feature } from 'bun:bundle'
import { getIsRemoteMode } from '../bootstrap/state.js'
import { CLAUDE_AI_INFERENCE_SCOPE } from '../constants/oauth.js'
import {
  checkGate_CACHED_OR_BLOCKING,
  getDynamicConfig_CACHED_MAY_BE_STALE,
  getFeatureValue_CACHED_MAY_BE_STALE,
} from '../services/analytics/growthbook.js'
// Namespace import breaks the bridgeEnabled → auth → config → bridgeEnabled
// cycle — authModule.foo is a live binding, so by the time the helpers below
// call it, auth.js is fully loaded. Previously used require() for the same
// deferral, but require() hits a CJS cache that diverges from the ESM
// namespace after mock.module() (daemon/auth.test.ts), breaking spyOn.
import * as authModule from '../utils/auth.js'
import type { AppState } from '../state/AppStateStore.js'
import { getGlobalConfig } from '../utils/config.js'
import { isDebugMode } from '../utils/debug.js'
import { isBareMode, isEnvTruthy } from '../utils/envUtils.js'
import { isFirstPartyProvider } from '../utils/model/providers.js'
import { lt } from '../utils/semver.js'
import { getSessionSettingsCache } from '../utils/settings/settingsCache.js'
import {
  type AttestationFilterPolicy,
  DEFAULT_ATTESTATION_FILTER_POLICY,
  parseAttestationFilterPolicy,
} from './deviceAttestation.js'

/**
 * Runtime check for bridge mode entitlement.
 *
 * Remote Control requires a claude.ai subscription (the bridge auths to CCR
 * with the claude.ai OAuth token) and the first-party API provider. The
 * subscription check is false when an API key or auth token takes precedence
 * over claude.ai OAuth.
 * See github.com/deshaw/anthropic-issues/issues/24.
 *
 * The `feature('BRIDGE_MODE')` guard ensures the GrowthBook string literal
 * is only referenced when bridge mode is enabled at build time.
 */
export function hasBridgeEntitlement(): boolean {
  // Positive ternary pattern — see docs/feature-gating.md.
  // Negative pattern (if (!feature(...)) return) does not eliminate
  // inline string literals from external builds.
  return feature('BRIDGE_MODE')
    ? isFirstPartyProvider() &&
        isClaudeAISubscriber() &&
        getFeatureValue_CACHED_MAY_BE_STALE('tengu_ccr_bridge', false)
    : false
}

function isBridgeCheckBypassed(): boolean {
  return false
}

/**
 * The `disableRemoteControl` setting, read from the merged settings cached for
 * this session (false while nothing is cached).
 */
export function isRemoteControlHardDisabled(): boolean {
  return getSessionSettingsCache()?.settings.disableRemoteControl === true
}

/**
 * Whether Remote Control can be used in this session: entitlement, not already
 * running inside a remote session, and not turned off by
 * `disableRemoteControl`.
 */
export function isBridgeEnabled(): boolean {
  if (isBridgeCheckBypassed()) return true
  if (isRemoteControlHardDisabled()) return false
  return feature('BRIDGE_MODE')
    ? !isRunningInRemoteEnvironment() && hasBridgeEntitlement()
    : false
}

/**
 * Blocking entitlement check for Remote Control.
 *
 * Returns cached `true` immediately (fast path). If the disk cache says
 * `false` or is missing, awaits GrowthBook init and fetches the fresh
 * server value (slow path, max ~5s), then writes it to disk.
 *
 * Use at entitlement gates where a stale `false` would unfairly block access.
 * For user-facing error paths, prefer `getBridgeDisabledReason()` which gives
 * a specific diagnostic. For render-body UI visibility checks, use
 * `isBridgeEnabled()` instead.
 */
export async function isBridgeEnabledBlocking(): Promise<boolean> {
  if (isBridgeCheckBypassed()) return true
  if (isRemoteControlHardDisabled()) return false
  return feature('BRIDGE_MODE')
    ? isFirstPartyProvider() &&
        !isRunningInRemoteEnvironment() &&
        isClaudeAISubscriber() &&
        (await checkGate_CACHED_OR_BLOCKING('tengu_ccr_bridge'))
    : false
}

/**
 * Diagnostic message for why Remote Control is unavailable, or null if
 * it's enabled. Call this instead of a bare `isBridgeEnabledBlocking()`
 * check when you need to show the user an actionable error.
 *
 * The GrowthBook gate targets on organizationUUID, which comes from
 * config.oauthAccount — populated by /api/oauth/profile during login.
 * That endpoint requires the user:profile scope. Tokens without it
 * (setup-token, CLAUDE_CODE_OAUTH_TOKEN env var, or pre-scope-expansion
 * logins) leave oauthAccount unpopulated, so the gate falls back to
 * false and users see a dead-end "not enabled" message with no hint
 * that re-login would fix it. See CC-1165 / gh-33105.
 */
export async function getBridgeDisabledReason(): Promise<string | null> {
  if (isBridgeCheckBypassed()) return null
  if (feature('BRIDGE_MODE')) {
    if (!isFirstPartyProvider()) {
      return 'Remote Control is only available when using Claude via api.anthropic.com.'
    }
    if (isRunningInRemoteEnvironment()) {
      return 'Remote Control is not available inside a remote session.'
    }
    if (isRemoteControlHardDisabled()) {
      return "Remote Control is disabled by your organization's policy (managed setting `disableRemoteControl`)."
    }
    if (!hasClaudeAIInferenceScope()) {
      return 'Remote Control requires a claude.ai subscription. Run `claude auth login` to sign in with your claude.ai account.'
    }
    if (!isClaudeAISubscriber()) {
      return getSubscriptionAuthReason()
    }
    if (!hasProfileScope()) {
      return 'Remote Control requires a full-scope login token. Long-lived tokens (from `claude setup-token` or CLAUDE_CODE_OAUTH_TOKEN) are limited to inference-only for security reasons. Run `claude auth login` to use Remote Control.'
    }
    if (!getOauthAccountInfo()?.organizationUuid) {
      return 'Unable to determine your organization for Remote Control eligibility. Run `claude auth login` to refresh your account information.'
    }
    if (!(await checkGate_CACHED_OR_BLOCKING('tengu_ccr_bridge'))) {
      return 'Remote Control is not yet enabled for your account.'
    }
    return null
  }
  return 'Remote Control is not available in this build.'
}

/**
 * Auth state to append to a Remote Control login or availability error, or an
 * empty string outside debug mode. Credentials and the organization ID are
 * reported only as set or unset.
 */
export function getBridgeAuthDebugInfo(): string {
  if (!isDebugMode()) return ''
  const presence = (value: string | undefined) => (value ? 'set' : 'unset')
  try {
    const tokens = authModule.getClaudeAIOAuthTokens()
    const providerEnv = [
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
      'CLAUDE_CODE_USE_ANTHROPIC_AWS',
      'CLAUDE_CODE_USE_MANTLE',
    ].filter(name => isEnvTruthy(process.env[name]))
    return [
      '',
      '[debug] Remote Control auth state:',
      `  isBareMode=${isBareMode()}`,
      `  hasOAuthAccessToken=${!!tokens?.accessToken}`,
      `  oauthScopes=${tokens?.scopes?.join(',') ?? 'none'}`,
      `  hasClaudeAIInferenceScope=${hasClaudeAIInferenceScope()}`,
      `  isClaudeAISubscriber=${isClaudeAISubscriber()}`,
      `  hasProfileScope=${hasProfileScope()}`,
      `  oauthAccount.organizationUuid=${getOauthAccountInfo()?.organizationUuid ? 'set' : 'unset'}`,
      `  ANTHROPIC_API_KEY=${presence(process.env.ANTHROPIC_API_KEY)}`,
      `  ANTHROPIC_AUTH_TOKEN=${presence(process.env.ANTHROPIC_AUTH_TOKEN)}`,
      `  apiKeyHelper=${authModule.getConfiguredApiKeyHelper() ? 'set' : 'unset'}`,
      `  CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR=${presence(process.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR)}`,
      `  CLAUDE_CODE_OAUTH_TOKEN=${presence(process.env.CLAUDE_CODE_OAUTH_TOKEN)}`,
      `  ANTHROPIC_UNIX_SOCKET=${presence(process.env.ANTHROPIC_UNIX_SOCKET)}`,
      `  3P env=${providerEnv.length ? providerEnv.join(',') : 'none'}`,
    ].join('\n')
  } catch (err) {
    return `\n[debug] failed to collect auth state: ${err}`
  }
}

/**
 * Why Remote Control is unavailable to a session that holds the inference
 * scope but is not a claude.ai subscriber: names the API key or token source
 * that takes precedence, and how to stop using it where known.
 */
function getSubscriptionAuthReason(): string {
  const prefix = 'Remote Control requires claude.ai subscription auth.'
  const suffix = 'to use Remote Control.'
  try {
    const { source } = authModule.getAnthropicApiKeyWithSource({
      skipRetrievingKeyFromApiKeyHelper: true,
    })
    if (source === 'ANTHROPIC_API_KEY') {
      return `${prefix} ANTHROPIC_API_KEY is set, so this session is using API-key auth — unset it (or run in a shell without it) ${suffix}`
    }
    if (source === 'apiKeyHelper') {
      return `${prefix} apiKeyHelper is configured, so this session is using API-key auth — unset it ${suffix}`
    }
    if (process.env.ANTHROPIC_AUTH_TOKEN) {
      return `${prefix} ANTHROPIC_AUTH_TOKEN is set, so this session is using API-key auth — unset it (or run in a shell without it) ${suffix}`
    }
    const { source: tokenSource } = authModule.getAuthTokenSource()
    const howToDisable =
      authModule.describeHowToDisableAuthTokenSource(tokenSource)
    if (tokenSource !== 'none' && howToDisable) {
      return `${prefix} This session is using ${tokenSource} auth — ${howToDisable}`
    }
    if (process.env.ANTHROPIC_UNIX_SOCKET) {
      return `${prefix} ANTHROPIC_UNIX_SOCKET is set (claude ssh remote), and the local proxy is API-key-authed.`
    }
  } catch {}
  return `${prefix} Unset ANTHROPIC_API_KEY / apiKeyHelper / ANTHROPIC_AUTH_TOKEN ${suffix}`
}

// try/catch: main.tsx:5698 calls isBridgeEnabled() while defining the Commander
// program, before enableConfigs() runs, and getGlobalConfig() throws "Config
// accessed before allowed" there. Pre-config, no OAuth token can exist anyway —
// false is correct. Same swallow getFeatureValue_CACHED_MAY_BE_STALE already
// does at growthbook.ts:775-780.
function hasClaudeAIInferenceScope(): boolean {
  try {
    return Boolean(
      authModule
        .getClaudeAIOAuthTokens()
        ?.scopes?.includes(CLAUDE_AI_INFERENCE_SCOPE),
    )
  } catch {
    return false
  }
}
function isClaudeAISubscriber(): boolean {
  try {
    return authModule.isClaudeAISubscriber()
  } catch {
    return false
  }
}
function hasProfileScope(): boolean {
  try {
    return authModule.hasProfileScope()
  } catch {
    return false
  }
}
function getOauthAccountInfo(): ReturnType<
  typeof getGlobalConfig
>['oauthAccount'] {
  try {
    return getGlobalConfig().oauthAccount
  } catch {
    return undefined
  }
}
function getAutoUploadSessionsSetting(): boolean | undefined {
  try {
    return (
      getSessionSettingsCache()?.settings.autoUploadSessions ??
      getGlobalConfig().autoUploadSessions
    )
  } catch {
    return undefined
  }
}

/** Running in a remote environment, or driving one (`--remote`). */
export function isRunningInRemoteEnvironment(): boolean {
  return isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) || getIsRemoteMode()
}

/**
 * Kill-switch for the `cse_*` → `session_*` client-side retag shim.
 *
 * The shim exists because compat/convert.go:27 validates TagSession and the
 * claude.ai frontend routes on `session_*`, while v2 worker endpoints hand out
 * `cse_*`. Once the server tags by environment_kind and the frontend accepts
 * `cse_*` directly, flip this to false to make toCompatSessionId a no-op.
 * Defaults to true — the shim stays active until explicitly disabled.
 */
export function isCseShimEnabled(): boolean {
  return feature('BRIDGE_MODE')
    ? getFeatureValue_CACHED_MAY_BE_STALE(
        'tengu_bridge_repl_v2_cse_shim_enabled',
        true,
      )
    : true
}

/**
 * The device attestation policy for inbound bridge events: not enforced unless
 * the tengu_bridge_attestation_enforce gate is on, which takes the accepted
 * statuses from tengu_bridge_attestation_enforce_config.
 */
export function getAttestationFilterPolicy(): AttestationFilterPolicy {
  const enforced = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_bridge_attestation_enforce',
    false,
  )
  if (!enforced) return DEFAULT_ATTESTATION_FILTER_POLICY
  const config = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_bridge_attestation_enforce_config',
    {},
  )
  return parseAttestationFilterPolicy(config)
}

/** Whether permission response events are sent on the CCR v2 events route. */
export function isCcrV2SendEventsEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_ccr_v2_send_events_cli',
    false,
  )
}

/**
 * Returns an error message if the current CLI version is below the
 * minimum required for the v1 (env-based) Remote Control path, or null if the
 * version is fine. The v2 (env-less) path uses checkReplBridgeMinVersion()
 * in replBridgeConfig.ts instead — the two implementations have independent
 * version floors.
 *
 * Uses cached (non-blocking) GrowthBook config. If GrowthBook hasn't
 * loaded yet, the default '0.0.0' means the check passes — a safe fallback.
 */
export function checkBridgeMinVersion(): string | null {
  const config = getDynamicConfig_CACHED_MAY_BE_STALE<{
    minVersion: string
  }>('tengu_bridge_min_version', { minVersion: '0.0.0' })
  if (config.minVersion && lt(MACRO.VERSION, config.minVersion)) {
    return `Your version of Claude Code (${MACRO.VERSION}) is too old for Remote Control.\nVersion ${config.minVersion} or higher is required. Run \`claude update\` to update.`
  }
  return null
}

/**
 * Default for remoteControlAtStartup when the user hasn't explicitly set it.
 * When the CCR_AUTO_CONNECT build flag is present (ant-only) and the
 * tengu_cobalt_harbor GrowthBook gate is on, all sessions connect to CCR by
 * default — the user can still opt out by setting remoteControlAtStartup=false
 * in config (explicit settings always win over this default).
 *
 * Defined here rather than in config.ts to avoid a direct
 * config.ts → growthbook.ts import cycle (growthbook.ts → user.ts → config.ts).
 */
export function getCcrAutoConnectDefault(): boolean {
  if (isRunningInRemoteEnvironment()) return false
  if (isPersistentRemoteSessionEnabled()) return true
  return feature('CCR_AUTO_CONNECT')
    ? getFeatureValue_CACHED_MAY_BE_STALE('tengu_cobalt_harbor', false)
    : false
}

/**
 * Persistent remote sessions: Remote Control connects by default and the
 * local transcript is mirrored to the session as CCR v2 internal events
 * (see bridge/persistenceSync.ts). Not enabled in external builds.
 */
export function isPersistentRemoteSessionEnabled(): boolean {
  return false
}

/**
 * With this on, Remote Control also enables session persistence, as for
 * persistent remote sessions.
 */
export function isRemoteControlInternalEventsEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_amber_relay', false)
}

/**
 * Opt-in CCR mirror mode — every local session spawns an outbound-only
 * Remote Control session that receives forwarded events. Separate from
 * getCcrAutoConnectDefault (bidirectional Remote Control). Env var wins for
 * local opt-in; GrowthBook controls rollout.
 */
export function isCcrMirrorEnabled(): boolean {
  return feature('CCR_MIRROR')
    ? isEnvTruthy(process.env.CLAUDE_CODE_CCR_MIRROR) ||
        getFeatureValue_CACHED_MAY_BE_STALE('tengu_ccr_mirror', false)
    : false
  // Unreachable. The bundle keeps getAutoUploadSessionsSetting without a
  // visible caller; a reference after a return keeps it. Inferred to belong to
  // the mirror gate
  getAutoUploadSessionsSetting()
}

export function isPreviewHmrEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_bridge_vivid', false)
}

/**
 * Set the Remote Control toggle in app state (used when
 * remoteControlAtStartup changes). Turning it off leaves an outbound-only
 * mirror running; any other change makes the bridge bidirectional.
 */
export function applyRemoteControlToAppState(
  state: AppState,
  enabled: boolean,
): AppState {
  if (state.replBridgeOutboundOnly && !enabled) return state
  if (state.replBridgeEnabled === enabled && !state.replBridgeOutboundOnly) {
    return state
  }
  return {
    ...state,
    replBridgeEnabled: enabled,
    replBridgeOutboundOnly: false,
  }
}

/**
 * Turn the outbound-only mirror on or off, unless Remote Control is already
 * enabled in bidirectional mode.
 */
export function applyAutoUploadSessionsToAppState(
  state: AppState,
  enabled: boolean,
): AppState {
  if (state.replBridgeEnabled && !state.replBridgeOutboundOnly) return state
  if (
    state.replBridgeEnabled === enabled &&
    state.replBridgeOutboundOnly === enabled
  ) {
    return state
  }
  return {
    ...state,
    replBridgeEnabled: enabled,
    replBridgeOutboundOnly: enabled,
  }
}
