import React, { useState } from 'react'
import { getTotalOutputTokens } from '../../bootstrap/state.js'
import { Byline } from '../../components/design-system/Byline.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { EmptyState } from '../../components/design-system/EmptyState.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { StatusIcon } from '../../components/design-system/StatusIcon.js'
import { GOAL_ICON } from '../../constants/figures.js'
import { Box, Text, useInterval } from '../../ink.js'
import { useAppState } from '../../state/appStoreContext.js'
import type { Message } from '../../types/message.js'
import { formatDuration, formatTokens } from '../../utils/format.js'
import { firstLineOf, plural } from '../../utils/stringUtils.js'
import { findLastAchievedGoal } from '../../utils/sessionGoal.js'

type Props = {
  messages: Message[]
  onDone: () => void
}

/**
 * What a bare /goal shows: the active goal with how long it has run, the turns
 * evaluated and the output tokens spent since it was set; else the latest
 * achieved goal of the transcript; else that no goal is set.
 */
export function GoalStatusDialog({ messages, onDone }: Props): React.ReactNode {
  const goal = useAppState(s => s.activeGoal)
  // Re-render every second while a goal is set
  const [, setTick] = useState(0)
  useInterval(() => setTick(n => n + 1), goal ? 1000 : null)

  if (goal) {
    const running = formatDuration(Date.now() - goal.setAt, {
      mostSignificantOnly: true,
    })
    const tokens = formatTokens(getTotalOutputTokens() - goal.tokensAtStart)
    const parts = [
      `running ${running}`,
      goal.iterations > 0 &&
        `${goal.iterations} ${plural(goal.iterations, 'turn')}`,
      `${tokens} tokens`,
    ].filter(Boolean)
    const subtitle = parts.join(' · ')
    return (
      <Dialog
        title={`${GOAL_ICON} Goal active`}
        subtitle={subtitle}
        onCancel={onDone}
        inputGuide={
          <Byline>
            <Text>/goal clear to stop early</Text>
            <KeyboardShortcutHint chord="escape" action="dismiss" />
          </Byline>
        }
      >
        <Box flexDirection="column">
          <GoalRow label="Goal">{goal.condition}</GoalRow>
          {goal.lastReason ? (
            <GoalRow label="Last check">
              {firstLineOf(goal.lastReason.trim())}
            </GoalRow>
          ) : null}
        </Box>
      </Dialog>
    )
  }

  const achieved = findLastAchievedGoal(messages)
  if (achieved) {
    const stats: string[] = []
    if (achieved.durationMs !== undefined) {
      stats.push(
        formatDuration(achieved.durationMs, { mostSignificantOnly: true }),
      )
    }
    if (achieved.iterations !== undefined) {
      stats.push(
        `${achieved.iterations} ${plural(achieved.iterations, 'turn')}`,
      )
    }
    if (achieved.tokens !== undefined) {
      stats.push(`${formatTokens(achieved.tokens)} tokens`)
    }
    return (
      <Dialog
        title={
          <Text>
            <StatusIcon status="success" withSpace />
            Goal achieved
          </Text>
        }
        subtitle={stats.join(' · ')}
        color="success"
        onCancel={onDone}
        inputGuide={
          <Byline>
            <Text>/goal &lt;condition&gt; to set another</Text>
            <KeyboardShortcutHint chord="escape" action="dismiss" />
          </Byline>
        }
      >
        <GoalRow label="Goal">{achieved.condition}</GoalRow>
      </Dialog>
    )
  }

  return (
    <Dialog
      title="Goal"
      onCancel={onDone}
      inputGuide={<KeyboardShortcutHint chord="escape" action="dismiss" />}
    >
      <EmptyState hint="/goal <condition> to set one">No goal set</EmptyState>
    </Dialog>
  )
}

/** A `label: value` row, the value wrapping beside the label. */
function GoalRow({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}): React.ReactNode {
  return (
    <Box flexDirection="row">
      <Box flexShrink={0}>
        <Text dimColor>{label}: </Text>
      </Box>
      <Box flexGrow={1}>
        <Text wrap="wrap">{children}</Text>
      </Box>
    </Box>
  )
}
