// Whether background agents are unavailable to this process: the opt-out
// environment variable or setting.
import { isEnvTruthy } from '../utils/envUtils.js'
import { getSessionSettingsCache } from '../utils/settings/settingsCache.js'

export function isBackgroundAgentsDisabled(): boolean {
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_AGENT_VIEW) ||
    getSessionSettingsCache()?.settings.disableAgentView === true
  )
}
