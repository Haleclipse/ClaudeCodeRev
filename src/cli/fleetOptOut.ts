// Whether background agents are unavailable to this process: the opt-out
// environment variable or setting.
import { isEnvTruthy } from '../utils/envUtils.js'
import { getSessionSettingsCache } from '../utils/settings/settingsCache.js'

export function isBackgroundAgentsDisabled(): boolean {
  return getBackgroundAgentsDisabledReason() !== null
}

/** Why background agents are turned off for this process, or null if they are not. */
export function getBackgroundAgentsDisabledReason(): string | null {
  if (isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_AGENT_VIEW)) {
    return 'is disabled by CLAUDE_CODE_DISABLE_AGENT_VIEW'
  }
  if (getSessionSettingsCache()?.settings.disableAgentView === true) {
    return "is disabled by the 'disableAgentView' setting"
  }
  return null
}
