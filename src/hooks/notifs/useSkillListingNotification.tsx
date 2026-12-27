import isEqual from 'lodash-es/isEqual.js'
import { useEffect } from 'react'
import { getOriginalCwd, getSdkBetas } from '../../bootstrap/state.js'
import { getSkillOverride, getSkillToolCommands } from '../../commands.js'
import { useAppState, useSetAppState } from '../../state/appStoreContext.js'
import { computeSkillListingBudget } from '../../tools/SkillTool/listingBudget.js'
// Side-effect import; no visible usage.
import '../../tools/skillToolsEnabled.js'
import { getContextWindowForModel } from '../../utils/context.js'
import { logError } from '../../utils/log.js'
import {
  bytesPerTokenForModel,
  getDefaultMainLoopModelSetting,
  parseUserSpecifiedModel,
} from '../../utils/model/model.js'
import { getSkillUsageScore } from '../../utils/suggestions/skillUsageTracking.js'

/**
 * Keeps AppState.skillTruncationStats in step with the main loop model, whose
 * context window and bytes per token set the skill listing budget.
 */
export function useSkillListingNotification(): void {
  const setAppState = useSetAppState()
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  useEffect(() => {
    let cancelled = false
    getSkillToolCommands(getOriginalCwd())
      .then(skills => {
        if (cancelled) return
        const nameOnlyNames = new Set<string>(
          skills
            .filter(skill => getSkillOverride(skill) === 'name-only')
            .map(skill => skill.name),
        )
        const model = parseUserSpecifiedModel(
          mainLoopModel ?? getDefaultMainLoopModelSetting(),
        )
        const stats = computeSkillListingBudget(
          skills,
          getContextWindowForModel(model, getSdkBetas()),
          nameOnlyNames,
          skill => getSkillUsageScore(skill.name),
          bytesPerTokenForModel(model),
        )
        setAppState(prev =>
          isEqual(prev.skillTruncationStats, stats)
            ? prev
            : { ...prev, skillTruncationStats: stats },
        )
      })
      .catch(logError)
    return () => {
      cancelled = true
    }
  }, [mainLoopModel, setAppState])
}
