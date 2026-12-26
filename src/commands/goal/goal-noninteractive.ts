import type { LocalCommandCall } from '../../types/command.js'
import { plural } from '../../utils/stringUtils.js'
import {
  clearGoal,
  GOAL_CONDITION_MAX_LENGTH,
  setGoal,
} from '../../utils/sessionGoal.js'

export const call: LocalCommandCall = async (args, context) => {
  const condition = args.trim()
  if (condition === '') {
    const goal = context.getAppState().activeGoal
    return {
      type: 'text',
      value: goal
        ? `Goal active: ${goal.condition} (${goal.iterations} ${plural(goal.iterations, 'iteration')})`
        : 'No goal set. Usage: `/goal <condition>`',
    }
  }
  if (condition === 'clear') {
    const cleared = clearGoal(context)
    return {
      type: 'text',
      value: cleared === null ? 'No goal set' : `Goal cleared: ${cleared}`,
    }
  }
  if (condition.length > GOAL_CONDITION_MAX_LENGTH) {
    return {
      type: 'text',
      value: `Goal condition is limited to ${GOAL_CONDITION_MAX_LENGTH} characters (got ${condition.length})`,
    }
  }
  setGoal(condition, context)
  return { type: 'text', value: `Goal set: ${condition}` }
}
