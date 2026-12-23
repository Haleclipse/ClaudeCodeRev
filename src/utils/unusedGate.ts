import { feature } from 'bun:bundle'
import { memoize } from 'lodash-es'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'

// Gate for the verification agent. VERIFICATION_AGENT is off in this build, so
// the body folds to false and the readers are compiled out.
export const unusedGate = memoize((): boolean =>
  feature('VERIFICATION_AGENT')
    ? getFeatureValue_CACHED_MAY_BE_STALE('tengu_hive_evidence', false)
    : false,
)
