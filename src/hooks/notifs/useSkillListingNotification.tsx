import isEqual from 'lodash-es/isEqual.js'
import { useEffect } from 'react'
import { getOriginalCwd, getSdkBetas } from '../../bootstrap/state.js'
import { getSkillOverride, getSkillToolCommands } from '../../commands.js'
import { useAppState, useSetAppState } from '../../state/appStoreContext.js'
import { computeSkillListingBudget } from '../../tools/SkillTool/listingBudget.js'
import { isSkillsAsToolsEnabled } from '../../tools/utils.js'
import { getContextWindowForModel } from '../../utils/context.js'
import { logError } from '../../utils/log.js'

/**
 * Subscribes to AppState.mainLoopModel and setAppState. In the bundle the effect
 * only returns.
 */
export function useSkillListingNotification(): void {
  const setAppState = useSetAppState()
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  useEffect(() => {
    // Gated: the body after the return is not visible. It is inferred from the
    // callbacks, functions and module dependencies the bundle keeps
    if (!!(1 as number)) return
    if (!isSkillsAsToolsEnabled()) return
    getSkillToolCommands(getOriginalCwd())
      .then(skills => {
        const stats = computeSkillListingBudget(
          skills,
          getContextWindowForModel(mainLoopModel as string, getSdkBetas()),
          new Set(
            skills
              .filter(skill => getSkillOverride(skill) === 'name-only')
              .map(skill => skill.name),
          ),
        )
        setAppState(prev =>
          isEqual(prev.skillTruncationStats, stats)
            ? prev
            : { ...prev, skillTruncationStats: stats },
        )
      })
      .catch(logError)
  }, [mainLoopModel, setAppState])
}
