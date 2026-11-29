// Leaf config module — intentionally minimal imports so UI components
// can read the auto-dream enabled state without dragging in the forked
// agent / task registry / message builder chain that autoDream.ts pulls in.

import { isTeamMemoryActiveForCwd } from '../../memdir/teamMemPaths.js'
import { getInitialSettings } from '../../utils/settings/settings.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'

export function getAutoDreamConfig(): {
  enabled?: unknown
  available?: unknown
} | null {
  return getFeatureValue_CACHED_MAY_BE_STALE<{
    enabled?: unknown
    available?: unknown
  } | null>('tengu_onyx_plover', null)
}

/**
 * Whether auto-dream is offered at all: tengu_onyx_plover's `enabled` or
 * `available` is true; otherwise when team memory is active for this repo.
 */
export function isAutoDreamAvailable(): boolean {
  const config = getAutoDreamConfig()
  if (config?.enabled === true || config?.available === true) return true
  return isTeamMemoryActiveForCwd()
}

/**
 * Whether background memory consolidation should run. Off unless auto-dream
 * is available; then the user setting (autoDreamEnabled in settings.json)
 * overrides the GrowthBook default when explicitly set; otherwise true when
 * tengu_onyx_plover's `enabled` is true, else whether team memory is active
 * for this repo.
 */
export function isAutoDreamEnabled(): boolean {
  if (!isAutoDreamAvailable()) return false
  const setting = getInitialSettings().autoDreamEnabled
  if (setting !== undefined) return setting
  if (getAutoDreamConfig()?.enabled === true) return true
  return isTeamMemoryActiveForCwd()
}
