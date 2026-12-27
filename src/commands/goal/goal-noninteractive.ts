import { logFeatureSad } from '../../services/analytics/featureHealth.js'
import type { LocalCommandCall } from '../../types/command.js'
import { plural } from '../../utils/stringUtils.js'
import {
  clearGoal,
  formatLastCheck,
  GOAL_CONDITION_MAX_LENGTH,
  goalSetReminder,
  isGoalClearWord,
  setGoal,
} from '../../utils/sessionGoal.js'

export const call: LocalCommandCall = async (args, context) => {
  const condition = args.trim()
  if (condition === '') {
    const goal = context.getAppState().activeGoal
    if (!goal) {
      return {
        type: 'text',
        value: 'No goal set. Usage: `/goal <condition>`',
      }
    }
    const progress =
        goal.iterations === 0
          ? 'not yet evaluated'
          : `${goal.iterations} ${plural(goal.iterations, 'turn')}`,
      lastCheck = goal.lastReason ? `\n${formatLastCheck(goal.lastReason)}` : ''
    return {
      type: 'text',
      value: `Goal active: ${goal.condition} (${progress})${lastCheck}`,
    }
  }
  if (isGoalClearWord(condition)) {
    const cleared = clearGoal(context)
    return {
      type: 'text',
      value: cleared === null ? 'No goal set' : `Goal cleared: ${cleared}`,
    }
  }
  if (condition.length > GOAL_CONDITION_MAX_LENGTH) {
    logFeatureSad('goal_set', 'too_long')
    return {
      type: 'text',
      value: `Goal condition is limited to ${GOAL_CONDITION_MAX_LENGTH} characters (got ${condition.length})`,
    }
  }
  const error = setGoal(condition, context)
  if (error !== null) {
    return { type: 'text', value: error }
  }
  // The goal is sent as a query, so work on it starts right away
  return {
    type: 'query',
    value: `Goal set: ${condition}`,
    prompt: goalSetReminder(condition),
  }
}
