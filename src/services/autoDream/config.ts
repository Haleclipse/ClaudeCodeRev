// Leaf config module — intentionally minimal imports so UI components
// can read the auto-dream enabled state without dragging in the forked
// agent / task registry / message builder chain that autoDream.ts pulls in.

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
 * `available` is true.
 */
export function isAutoDreamAvailable(): boolean {
  const config = getAutoDreamConfig()
  return config?.enabled === true || config?.available === true
}

/**
 * Whether background memory consolidation should run. Off unless auto-dream
 * is available; then the user setting (autoDreamEnabled in settings.json)
 * overrides the GrowthBook default when explicitly set; otherwise falls
 * through to tengu_onyx_plover's `enabled`.
 */
export function isAutoDreamEnabled(): boolean {
  if (!isAutoDreamAvailable()) return false
  const setting = getInitialSettings().autoDreamEnabled
  if (setting !== undefined) return setting
  return getAutoDreamConfig()?.enabled === true
}
