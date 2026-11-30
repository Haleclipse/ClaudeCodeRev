import { useEffect } from 'react'
import { type Command, getSkillOverride } from '../../commands.js'
import { useAppState, useSetAppState } from '../../state/appStoreContext.js'

/**
 * Subscribes to AppState.mainLoopModel and setAppState. The effect body is
 * empty in this build.
 */
export function useSkillListingNotification(): void {
  const setAppState = useSetAppState()
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  useEffect(() => {}, [mainLoopModel, setAppState])
}

function isNameOnlySkill(skill: Command): boolean {
  return getSkillOverride(skill) === 'name-only'
}
