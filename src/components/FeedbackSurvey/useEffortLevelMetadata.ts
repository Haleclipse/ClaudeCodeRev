/**
 * The effort field of feedback survey events: the level the main loop model
 * runs at, when it supports effort levels.
 */

import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../services/analytics/index.js'
import { useAppState } from '../../state/appStoreContext.js'
import { getSupportedEffortLevel } from '../../utils/effort.js'
import { getMainLoopModel } from '../../utils/model/model.js'

export function useEffortLevelMetadata(): {
  effort_level?: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
} {
  const effortValue = useAppState(s => s.effortValue)
  const effortLevel = getSupportedEffortLevel(getMainLoopModel(), effortValue)
  return effortLevel
    ? {
        effort_level:
          effortLevel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }
    : {}
}
