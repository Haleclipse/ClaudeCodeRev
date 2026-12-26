import { GOAL_ICON } from '../../constants/figures.js'
import type { AppState } from '../../state/AppStateStore.js'
import type { LocalJSXCommandCall } from '../../types/command.js'
import { formatRelativeTimeAgo } from '../../utils/format.js'
import { plural } from '../../utils/stringUtils.js'
import {
  clearGoal,
  GOAL_CONDITION_MAX_LENGTH,
  setGoal,
} from '../../utils/sessionGoal.js'

/** What a bare /goal shows. */
function formatGoalStatus(goal: AppState['activeGoal']): string {
  if (!goal) return 'No goal set. Usage: `/goal <condition>`'
  const progress =
      goal.iterations === 0
        ? 'not yet evaluated'
        : `${goal.iterations} ${plural(goal.iterations, 'iteration')}`,
    setLine = `set ${formatRelativeTimeAgo(new Date(goal.setAt))} · `
  return [
    `${GOAL_ICON} Goal: ${goal.condition}`,
    `${setLine}${progress}`,
    '`/goal clear` to remove',
  ].join('\n')
}

/** Tells the model a goal was set, so it starts on it or asks what to do. */
const goalSetReminder = (condition: string): string =>
  `A session-scoped Stop hook has been set with condition: "${condition}". Briefly confirm to the user that you'll keep working until that condition is met (or they clear it via \`/goal clear\`). If they haven't yet given you a task to work on, ask what you should be doing — otherwise continue with it. The hook will block stopping until the condition holds.`

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  const condition = args.trim()
  if (condition === '') {
    onDone(formatGoalStatus(context.getAppState().activeGoal), {
      display: 'system',
    })
    return null
  }
  if (condition === 'clear') {
    const cleared = clearGoal(context)
    onDone(cleared === null ? 'No goal set' : `Goal cleared: ${cleared}`, {
      display: 'system',
    })
    return null
  }
  if (condition.length > GOAL_CONDITION_MAX_LENGTH) {
    onDone(
      `Goal condition is limited to ${GOAL_CONDITION_MAX_LENGTH} characters (got ${condition.length})`,
      { display: 'system' },
    )
    return null
  }
  setGoal(condition, context)
  onDone(`Goal set: ${condition}`, {
    shouldQuery: true,
    metaMessages: [goalSetReminder(condition)],
  })
  return null
}
