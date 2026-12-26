// Left arrow on an empty prompt into the agents view, and the record that the
// user has used background sessions.
import { getIsRemoteMode } from '../bootstrap/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { getGlobalConfig, saveGlobalConfig } from '../utils/config.js'
import { isAgentsFleetEnabled } from './fleetGate.js'

/**
 * Whether left arrow on an empty prompt opens the agents view: once background
 * sessions have been used, or with `tengu_fg_left_arrow_agents` on.
 */
export function isFgLeftArrowAgentsAvailable(): boolean {
  return (
    isAgentsFleetEnabled() &&
    !getIsRemoteMode() &&
    (getGlobalConfig().hasUsedAgentsFleet === true ||
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_fg_left_arrow_agents', false))
  )
}

/** Set `hasUsedAgentsFleet` in the global config, unless it is already set. */
export function markAgentsFleetUsed(): void {
  if (getGlobalConfig().hasUsedAgentsFleet) return
  saveGlobalConfig(current =>
    current.hasUsedAgentsFleet
      ? current
      : { ...current, hasUsedAgentsFleet: true },
  )
}
