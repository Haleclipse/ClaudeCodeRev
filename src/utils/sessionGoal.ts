import { randomUUID } from 'crypto'
import {
  getIsNonInteractiveSession,
  getSessionId,
  getTotalOutputTokens,
} from '../bootstrap/state.js'
import {
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import type { AppState } from '../state/AppStateStore.js'
import type { LocalJSXCommandContext } from '../types/command.js'
import type { AttachmentMessage, Message } from '../types/message.js'
import type { Attachment } from './attachments.js'
import { checkHasTrustDialogAccepted } from './config.js'
import {
  shouldAllowManagedHooksOnly,
  shouldDisableAllHooksIncludingManaged,
} from './hooks/hooksConfigSnapshot.js'
import { getSessionHooks } from './hooks/sessionHooks.js'
import type { PromptHook } from './settings/types.js'
import { firstLineOf } from './stringUtils.js'

/**
 * The session goal (/goal): a prompt Stop hook of this session that keeps the
 * turn going until its condition holds, mirrored in AppState.activeGoal.
 */

/** Longest condition /goal accepts. */
export const GOAL_CONDITION_MAX_LENGTH = 4000

/** Arguments of /goal that clear the goal, in any case. */
const GOAL_CLEAR_WORDS = new Set([
  'clear',
  'stop',
  'off',
  'reset',
  'none',
  'cancel',
])

/** Tells the model a goal was set, so it starts on it at once. */
export const goalSetReminder = (condition: string): string =>
  `A session-scoped Stop hook is now active with condition: "${condition}". Briefly acknowledge the goal, then immediately start (or continue) working toward it — treat the condition itself as your directive and do not pause to ask the user what to do. The hook will block stopping until the condition holds. It auto-clears once the condition is met — do not tell the user to run \`/goal clear\` after success; that's only for clearing a goal early.`

const GOAL_TRUST_REQUIRED_MESSAGE =
  '/goal is only available in trusted workspaces. Restart, accept the trust dialog, and try again.'
const GOAL_POLICY_DISABLED_MESSAGE =
  "/goal can't run while hooks are disabled (disableAllHooks or allowManagedHooksOnly is set in settings or by policy)."

/** What setting and clearing the goal reach into. */
type GoalContext = Pick<
  LocalJSXCommandContext,
  'getAppState' | 'sessionHooksRegistry' | 'setAppState' | 'applyMessageOp'
>

export function isGoalClearWord(arg: string): boolean {
  return GOAL_CLEAR_WORDS.has(arg.toLowerCase())
}

/** The latest achieved goal of the transcript, with what it took. */
export function findLastAchievedGoal(messages: Message[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (
      message?.type !== 'attachment' ||
      message.attachment.type !== 'goal_status'
    ) {
      continue
    }
    const status = message.attachment as Extract<
      Attachment,
      { type: 'goal_status' }
    >
    if (!status.met || status.sentinel) continue
    return {
      condition: status.condition,
      iterations: status.iterations,
      durationMs: status.durationMs,
      tokens: status.tokens,
    }
  }
  return null
}

/** The line a goal status shows for the latest evaluation. */
export function formatLastCheck(reason: string): string {
  return `Last check: ${firstLineOf(reason.trim())}`
}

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

/**
 * Why /goal cannot be used here, or null. It is off while hooks are disabled
 * (all of them, or all but the managed ones), and in an interactive session
 * whose workspace has not been trusted.
 */
export function getGoalUnavailableReason(): {
  message: string
  code: 'hooks_gate' | 'trust_gate'
} | null {
  if (
    shouldDisableAllHooksIncludingManaged() ||
    shouldAllowManagedHooksOnly()
  ) {
    return { message: GOAL_POLICY_DISABLED_MESSAGE, code: 'hooks_gate' }
  }
  if (!getIsNonInteractiveSession() && !checkHasTrustDialogAccepted()) {
    return { message: GOAL_TRUST_REQUIRED_MESSAGE, code: 'trust_gate' }
  }
  return null
}

/**
 * Replaces any goal with `condition`. Returns why it could not, or null.
 */
export function setGoal(
  condition: string,
  context: GoalContext,
): string | null {
  const unavailable = getGoalUnavailableReason()
  if (unavailable !== null) {
    logFeatureSad('goal_set', unavailable.code)
    return unavailable.message
  }
  const sessionId = getSessionId()
  for (const hook of getGoalHooks(context.getAppState(), sessionId)) {
    context.sessionHooksRegistry.remove(sessionId, 'Stop', hook)
  }
  context.sessionHooksRegistry.add(sessionId, 'Stop', '', {
    type: 'prompt',
    prompt: condition,
  })
  const activeGoal = {
    condition,
    iterations: 0,
    setAt: Date.now(),
    tokensAtStart: getTotalOutputTokens(),
  }
  context.setAppState(prev => ({ ...prev, activeGoal }))
  // Unmet marker: a resumed session finds the goal by it
  context.applyMessageOp({
    type: 'append',
    messages: [goalStatusMessage(false, condition)],
  })
  logEvent('tengu_stop_hook_added', {
    promptLength: condition.length,
    via: 'goal' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  logFeatureOk('goal_set')
  return null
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
  context.setAppState(prev =>
    prev.activeGoal === undefined
      ? prev
      : { ...prev, activeGoal: undefined },
  )
  context.applyMessageOp({
    type: 'append',
    messages: [goalStatusMessage(true, condition)],
  })
  logEvent('tengu_stop_hook_removed', {
    via: 'goal' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  return condition
}

// The transcript marker setting and clearing a goal leave behind
function goalStatusMessage(
  met: boolean,
  condition: string,
): AttachmentMessage {
  return {
    type: 'attachment',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    attachment: {
      type: 'goal_status',
      met,
      sentinel: true,
      condition,
    },
  }
}
