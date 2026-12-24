import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'

/** Hides the upgrade-to-Max offers and the switch-to-Max notice. */
export function isMaxUpsellHidden(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_idle_amber_finch', false)
}

/** Hides the switch-to-Pro notice. */
export function isProUpsellHidden(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_quiet_slate_wren', false)
}
