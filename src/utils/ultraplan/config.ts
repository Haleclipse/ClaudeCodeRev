import { isBridgeEnabled } from '../../bridge/bridgeEnabled.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { isPolicyAllowed } from '../../services/policyLimits/index.js'

type UltraplanConfig = {
  enabled?: boolean
}

/**
 * Runtime gate for ultraplan (GrowthBook tengu_ultraplan_config). Gates the
 * /ultraplan command, the keyword trigger and its prompt highlight, and the
 * ExitPlanMode "Ultraplan" option. Also requires the allow_remote_sessions
 * policy and isBridgeEnabled() (claude.ai subscription + tengu_ccr_bridge).
 */
export function isUltraplanEnabled(): boolean {
  return (
    getFeatureValue_CACHED_MAY_BE_STALE<UltraplanConfig | null>(
      'tengu_ultraplan_config',
      null,
    )?.enabled === true &&
    isPolicyAllowed('allow_remote_sessions') &&
    isBridgeEnabled()
  )
}
