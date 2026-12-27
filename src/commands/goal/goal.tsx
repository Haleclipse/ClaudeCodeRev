import React from 'react'
import { logFeatureSad } from '../../services/analytics/featureHealth.js'
import type { LocalJSXCommandCall } from '../../types/command.js'
import { GoalStatusDialog } from './GoalStatusDialog.js'
import {
  clearGoal,
  GOAL_CONDITION_MAX_LENGTH,
  goalSetReminder,
  isGoalClearWord,
  setGoal,
} from '../../utils/sessionGoal.js'

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  const condition = args.trim()
  if (condition === '') {
    return (
      <GoalStatusDialog
        messages={context.messages}
        onDone={() => onDone(undefined, { display: 'skip' })}
      />
    )
  }
  if (isGoalClearWord(condition)) {
    const cleared = clearGoal(context)
    onDone(cleared === null ? 'No goal set' : `Goal cleared: ${cleared}`, {
      display: 'system',
    })
    return null
  }
  if (condition.length > GOAL_CONDITION_MAX_LENGTH) {
    logFeatureSad('goal_set', 'too_long')
    onDone(
      `Goal condition is limited to ${GOAL_CONDITION_MAX_LENGTH} characters (got ${condition.length})`,
      { display: 'system' },
    )
    return null
  }
  const error = setGoal(condition, context)
  if (error !== null) {
    onDone(error, { display: 'system' })
    return null
  }
  onDone(`Goal set: ${condition}`, {
    shouldQuery: true,
    metaMessages: [goalSetReminder(condition)],
  })
  return null
}
