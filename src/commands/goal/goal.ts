import { GOAL_ICON } from '../../constants/figures.js'
import type { AppState } from '../../state/AppStateStore.js'
import type { LocalJSXCommandCall } from '../../types/command.js'
import type { Message } from '../../types/message.js'
import type { Attachment } from '../../utils/attachments.js'
import { formatDuration, formatRelativeTimeAgo } from '../../utils/format.js'
import { plural } from '../../utils/stringUtils.js'
import {
  clearGoal,
  formatLastCheck,
  GOAL_CONDITION_MAX_LENGTH,
  goalSetReminder,
  isGoalClearWord,
  setGoal,
} from '../../utils/sessionGoal.js'

/** What a bare /goal shows. */
function formatGoalStatus(
  goal: AppState['activeGoal'],
  messages: Message[],
): string {
  if (!goal) {
    const achieved = findLastAchievedGoal(messages)
    const lines = ['No goal set. Usage: `/goal <condition>`']
    if (achieved) {
      lines.push(`Last: ✔ ${achieved.condition} — ${achieved.stats}`)
    }
    return lines.join('\n')
  }
  const progress =
      goal.iterations === 0
        ? 'not yet evaluated'
        : `${goal.iterations} ${plural(goal.iterations, 'iteration')}`,
    setLine = `set ${formatRelativeTimeAgo(new Date(goal.setAt))} · `
  return [
    `${GOAL_ICON} Goal: ${goal.condition}`,
    `${setLine}${progress}`,
    goal.lastReason && formatLastCheck(goal.lastReason),
    '`/goal clear` to remove',
  ]
    .filter(Boolean)
    .join('\n')
}

// The latest achieved goal of the transcript, with its duration, turns and age
function findLastAchievedGoal(
  messages: Message[],
): { condition: string; stats: string } | null {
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
    const stats: string[] = []
    if (status.durationMs !== undefined) {
      stats.push(
        formatDuration(status.durationMs, { mostSignificantOnly: true }),
      )
    }
    if (status.iterations !== undefined) {
      stats.push(`${status.iterations} ${plural(status.iterations, 'turn')}`)
    }
    stats.push(formatRelativeTimeAgo(new Date(message.timestamp)))
    return { condition: status.condition, stats: stats.join(' · ') }
  }
  return null
}

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  const condition = args.trim()
  if (condition === '') {
    onDone(
      formatGoalStatus(context.getAppState().activeGoal, context.messages),
      { display: 'system' },
    )
    return null
  }
  if (isGoalClearWord(condition)) {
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
