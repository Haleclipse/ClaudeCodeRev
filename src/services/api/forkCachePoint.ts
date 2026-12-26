import { shouldIncludeFirstPartyOnlyBetas } from '../../utils/betas.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'

/**
 * Whether requests carry a second message cache breakpoint
 * (addCacheBreakpoints), and the memory forks skip their cache write.
 */
export function isForkCachePointEnabled(): boolean {
  return (
    shouldIncludeFirstPartyOnlyBetas() &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_basalt_spur', false)
  )
}
