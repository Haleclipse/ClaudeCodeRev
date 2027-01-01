import { getSessionId, getTotalOutputTokens } from '../bootstrap/state.js'
import { logFeatureSad } from '../services/analytics/featureHealth.js'
import { logEvent } from '../services/analytics/index.js'
import type { AppState } from '../state/AppStateStore.js'
import type { Message } from '../types/message.js'
import { addSessionHook } from './hooks/sessionHooks.js'
import { getGoalUnavailableReason } from './sessionGoal.js'

/**
 * The condition of the latest goal marker in the transcript, unless that marker
 * says the goal was met, cleared or judged unachievable.
 */
export function findGoalToRestore(
  messages: Message[] | undefined,
): string | null {
  if (!messages) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (
      message?.type !== 'attachment' ||
      message.attachment.type !== 'goal_status'
    ) {
      continue
    }
    return message.attachment.met || message.attachment.failed
      ? null
      : (message.attachment.condition as string)
  }
  return null
}

/**
 * Re-arm the goal Stop hook of a resumed session from its transcript. With no
 * goal to restore, or where /goal cannot be used, drop the one in AppState.
 */
export function restoreGoalFromTranscript(
  messages: Message[] | undefined,
  setAppState: (f: (prev: AppState) => AppState) => void,
): void {
  const condition = findGoalToRestore(messages)
  const unavailable = condition !== null ? getGoalUnavailableReason() : null
  if (unavailable !== null) logFeatureSad('goal_set', unavailable.code)
  if (condition === null || unavailable !== null) {
    setAppState(prev =>
      prev.activeGoal === undefined
        ? prev
        : { ...prev, activeGoal: undefined },
    )
    return
  }
  addSessionHook(setAppState, getSessionId(), 'Stop', '', {
    type: 'prompt',
    prompt: condition,
  })
  setAppState(prev => ({
    ...prev,
    activeGoal: {
      condition,
      iterations: 0,
      setAt: Date.now(),
      tokensAtStart: getTotalOutputTokens(),
    },
  }))
  logEvent('tengu_goal_restored_on_resume', {
    promptLength: condition.length,
  })
}
