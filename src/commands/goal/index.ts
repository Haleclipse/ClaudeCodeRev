import {
  getIsNonInteractiveSession,
  getIsRemoteMode,
} from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'

/** Whether /goal is turned on, a server-side gate. */
export function isGoalEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_maple_tide', false)
}

const goal = {
  type: 'local-jsx',
  name: 'goal',
  description: 'Set a goal — keep working until the condition is met',
  argumentHint: '[<condition> | clear]',
  immediate: true,
  isEnabled: isGoalEnabled,
  load: () => import('./goal.js'),
} satisfies Command

export const goalNonInteractive = {
  type: 'local',
  name: 'goal',
  supportsNonInteractive: true,
  thinClientDispatch: 'post-text',
  description: 'Set a goal — keep working until the condition is met',
  get isHidden() {
    return !getIsNonInteractiveSession()
  },
  isEnabled: () =>
    isGoalEnabled() && (getIsNonInteractiveSession() || getIsRemoteMode()),
  load: () => import('./goal-noninteractive.js'),
} satisfies Command

export default goal
