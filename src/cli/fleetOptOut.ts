// Whether background agents are unavailable to this process: the opt-out
// environment variable or setting, a third-party provider, or essential traffic
// only.
import { getGatewayAuth } from '../bootstrap/state.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { isEssentialTrafficOnly } from '../utils/privacyLevel.js'
import { getSessionSettingsCache } from '../utils/settings/settingsCache.js'

/** Whether requests go to a third-party provider. */
function isThirdPartyProvider(): boolean {
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_ANTHROPIC_AWS) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_MANTLE) ||
    getGatewayAuth() !== null
  )
}

export function isBackgroundAgentsDisabled(): boolean {
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_AGENTS_FLEET) ||
    getSessionSettingsCache()?.settings.disableBackgroundAgents === true ||
    isThirdPartyProvider() ||
    isEssentialTrafficOnly() ||
    false
  )
}
