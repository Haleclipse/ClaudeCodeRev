import { feature } from 'bun:bundle'
import { memoize } from 'lodash-es'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
// Side-effect import; no visible usage.
import '../tools/AgentTool/constants.js'
import '../tools/FileWriteTool/prompt.js'
import '../tools/REPLTool/constants.js'

// Gate for the verification agent. VERIFICATION_AGENT is off, so the body
// folds to false and the readers are compiled out.
export const unusedGate = memoize((): boolean =>
  feature('VERIFICATION_AGENT')
    ? getFeatureValue_CACHED_MAY_BE_STALE('tengu_hive_evidence', false)
    : false,
)
