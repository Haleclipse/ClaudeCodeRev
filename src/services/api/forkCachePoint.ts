import { shouldIncludeFirstPartyOnlyBetas } from '../../utils/betas.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'

/**
 * Whether requests pin a second message cache breakpoint at the fork point
 * (addCacheBreakpoints), and the memory forks skip their cache write.
 */
export function isForkCachePointEnabled(): boolean {
  return (
    shouldIncludeFirstPartyOnlyBetas() &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_basalt_spur', false)
  )
}
