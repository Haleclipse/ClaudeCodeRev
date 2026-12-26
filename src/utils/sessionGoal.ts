import { randomUUID } from 'crypto'
import { getSessionId } from '../bootstrap/state.js'
import { logFeatureOk } from '../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import type { AppState } from '../state/AppStateStore.js'
import type { LocalJSXCommandContext } from '../types/command.js'
import type { AttachmentMessage } from '../types/message.js'
import { getSessionHooks } from './hooks/sessionHooks.js'
import type { PromptHook } from './settings/types.js'

/**
 * The session goal (/goal): a prompt Stop hook of this session that keeps the
 * turn going until its condition holds, mirrored in AppState.activeGoal.
 */

/** Longest condition /goal accepts. */
export const GOAL_CONDITION_MAX_LENGTH = 4000

/** What setting and clearing the goal reach into. */
type GoalContext = Pick<
  LocalJSXCommandContext,
  'getAppState' | 'sessionHooksRegistry' | 'setActiveGoal' | 'applyMessageOp'
>

/** The goal hooks: this session's prompt Stop hooks with no matcher or skill root. */
export function getGoalHooks(
  appState: AppState,
  sessionId: string,
): PromptHook[] {
  const hooks: PromptHook[] = []
  for (const matcher of getSessionHooks(appState, sessionId, 'Stop').get(
    'Stop',
  ) ?? []) {
    if (matcher.matcher !== '' || matcher.skillRoot !== undefined) continue
    for (const hook of matcher.hooks) {
      if (hook.type === 'prompt') hooks.push(hook)
    }
  }
  return hooks
}

/** Replaces any goal with `condition`. */
export function setGoal(condition: string, context: GoalContext): void {
  const sessionId = getSessionId()
  for (const hook of getGoalHooks(context.getAppState(), sessionId)) {
    context.sessionHooksRegistry.remove(sessionId, 'Stop', hook)
  }
  context.sessionHooksRegistry.add(sessionId, 'Stop', '', {
    type: 'prompt',
    prompt: condition,
  })
  context.setActiveGoal({ condition, iterations: 0, setAt: Date.now() })
  logEvent('tengu_stop_hook_added', {
    promptLength: condition.length,
    via: 'goal' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  logFeatureOk('goal_set')
}

/** Removes the goal. Returns its condition, or null when there is none. */
export function clearGoal(context: GoalContext): string | null {
  const sessionId = getSessionId()
  const hooks = getGoalHooks(context.getAppState(), sessionId)
  if (hooks.length === 0) return null
  const condition = hooks[0]!.prompt
  for (const hook of hooks) {
    context.sessionHooksRegistry.remove(sessionId, 'Stop', hook)
  }
  context.setActiveGoal(undefined)
  context.applyMessageOp({
    type: 'append',
    messages: [goalClearedMessage(condition)],
  })
  logEvent('tengu_stop_hook_removed', {
    via: 'goal' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  return condition
}

function goalClearedMessage(condition: string): AttachmentMessage {
  return {
    type: 'attachment',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    attachment: {
      type: 'goal_status',
      met: true,
      cleared: true,
      condition,
    },
  }
}
