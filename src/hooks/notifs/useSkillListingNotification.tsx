import { useEffect } from 'react'
import isEqual from 'lodash-es/isEqual.js'
// Side-effect import; no visible usage.
import '../../bootstrap/state.js'
import { type Command, getSkillOverride } from '../../commands.js'
import { useAppState, useSetAppState } from '../../state/appStoreContext.js'
// Side-effect import; no visible usage.
import '../../tools/SkillTool/listingBudget.js'
import '../../tools/utils.js'
import '../../utils/context.js'
import '../../utils/log.js'

/**
 * Subscribes to AppState.mainLoopModel and setAppState. In the bundle the
 * effect only returns.
 */
export function useSkillListingNotification(): void {
  const setAppState = useSetAppState()
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  useEffect(() => {
    // The rest of the body is not visible. The condition folds to true in the
    // bundle, after React Compiler has recorded the dependencies.
    if (!(0 as number)) return
    isEqual(mainLoopModel, setAppState)
  }, [mainLoopModel, setAppState])
}

function isNameOnlySkill(skill: Command): boolean {
  return getSkillOverride(skill) === 'name-only'
}
