import figures from 'figures'
import * as React from 'react'
import { useEffect, useMemo, useState } from 'react'
import { PLAY_ICON } from '../../constants/figures.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { Box, Text } from '../../ink.js'
import { useAppState, useSetAppState } from '../../state/appStoreContext.js'
import { enterTeammateView } from '../../state/teammateViewHelpers.js'
import type { LocalAgentTaskState } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import type { TaskState } from '../../tasks/types.js'
import { formatDuration, formatNumber } from '../../utils/format.js'
import { firstLineOf } from '../../utils/stringUtils.js'
import { truncateToWidth } from '../../utils/truncate.js'
import { EmptyState } from '../design-system/EmptyState.js'
import { StatusIcon } from '../design-system/StatusIcon.js'
import { useTabHeaderFocus } from '../design-system/Tabs.js'

type Props = {
  onExit: () => void
}

function isRunningSubagent(task: TaskState): task is LocalAgentTaskState {
  return (
    task.type === 'local_agent' &&
    task.agentType !== 'main-session' &&
    task.status !== 'completed' &&
    task.status !== 'failed' &&
    task.status !== 'killed'
  )
}

function isFinishedSubagent(task: TaskState): task is LocalAgentTaskState {
  return (
    task.type === 'local_agent' &&
    task.agentType !== 'main-session' &&
    (task.status === 'completed' ||
      task.status === 'failed' ||
      task.status === 'killed')
  )
}

/** First line of a finished subagent's result (or error / description). */
function getFinishedSummary(task: LocalAgentTaskState): string {
  const text =
    (task.result?.content?.[0] as { text?: string } | undefined)?.text ??
    task.error ??
    task.description
  return truncateToWidth(firstLineOf(text), 60)
}

/**
 * Running tab of /agents: live subagents (oldest first) and up to five
 * recently finished ones (newest first). Enter opens the subagent's view,
 * x stops a running one, ↑ on the first row moves focus to the tab header.
 */
export function RunningAgentsTab({ onExit }: Props): React.ReactNode {
  const tasks = useAppState(s => s.tasks)
  const agentNameRegistry = useAppState(s => s.agentNameRegistry)
  const setAppState = useSetAppState()
  const { headerFocused, focusHeader } = useTabHeaderFocus()
  const [selectedId, setSelectedId] = useState<string>()
  // Bumped every second while subagents run, to refresh elapsed times
  const [, setTick] = useState(0)

  // agentNameRegistry maps name → id; rows look names up by task id
  const nameById = useMemo(() => {
    const names = new Map<string, string>()
    for (const [name, id] of agentNameRegistry) names.set(id, name)
    return names
  }, [agentNameRegistry])

  const runningAgents = useMemo(
    () =>
      Object.values(tasks)
        .filter(isRunningSubagent)
        .sort((a, b) => a.startTime - b.startTime),
    [tasks],
  )
  const completedAgents = useMemo(
    () =>
      Object.values(tasks)
        .filter(isFinishedSubagent)
        .sort((a, b) => (b.endTime ?? 0) - (a.endTime ?? 0))
        .slice(0, 5),
    [tasks],
  )
  const allAgents = useMemo(
    () => [...runningAgents, ...completedAgents],
    [runningAgents, completedAgents],
  )

  useEffect(() => {
    if (runningAgents.length === 0) return
    const timer = setInterval(set => set(n => n + 1), 1000, setTick)
    return () => clearInterval(timer)
  }, [runningAgents.length])

  const selectedIndex = allAgents.findIndex(t => t.id === selectedId)
  const selected =
    selectedIndex >= 0
      ? allAgents[selectedIndex]
      : selectedId === undefined
        ? allAgents[0]
        : undefined

  useEffect(() => {
    if (selected && selected.id !== selectedId) setSelectedId(selected.id)
  }, [selected, selectedId])

  const handleKeyDown = (e: KeyboardEvent) => {
    if (headerFocused) return
    // The selected row went away (e.g. evicted): ↑/↓ reselects the first row
    if (selectedId !== undefined && selectedIndex < 0) {
      if (e.key === 'up' || e.key === 'down') {
        e.preventDefault()
        setSelectedId(allAgents[0]?.id)
      }
      return
    }
    const index = selectedIndex < 0 ? 0 : selectedIndex
    if (e.key === 'up') {
      e.preventDefault()
      if (index === 0 || allAgents.length === 0) focusHeader()
      else setSelectedId(allAgents[index - 1]?.id)
      return
    }
    if (e.key === 'down') {
      e.preventDefault()
      setSelectedId(allAgents[Math.min(index + 1, allAgents.length - 1)]?.id)
      return
    }
    if (!selected) return
    if (e.key === 'return') {
      e.preventDefault()
      enterTeammateView(selected.id, setAppState)
      onExit()
      return
    }
    if (e.key === 'x' && selected.status === 'running') {
      e.preventDefault()
      selected.abortController?.abort()
    }
  }

  return (
    <Box flexDirection="column" tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
      {allAgents.length === 0 && (
        <EmptyState>No subagents are currently running.</EmptyState>
      )}
      {runningAgents.map(task => (
        <RunningAgentRow
          key={task.id}
          task={task}
          isSelected={task.id === selected?.id && !headerFocused}
          name={nameById.get(task.id)}
        />
      ))}
      {completedAgents.length > 0 && (
        <>
          <Box marginTop={runningAgents.length > 0 ? 1 : 0}>
            <Text bold dimColor>
              Recently completed
            </Text>
          </Box>
          {completedAgents.map(task => (
            <CompletedAgentRow
              key={task.id}
              task={task}
              isSelected={task.id === selected?.id && !headerFocused}
              name={nameById.get(task.id)}
            />
          ))}
        </>
      )}
    </Box>
  )
}

type AgentRowProps = {
  task: LocalAgentTaskState
  isSelected: boolean
  name: string | undefined
}

function RunningAgentRow({
  task,
  isSelected,
  name,
}: AgentRowProps): React.ReactNode {
  const summary = truncateToWidth(
    task.progress?.summary || task.description,
    50,
  )
  const elapsed = formatDuration(
    Math.max(0, Date.now() - task.startTime - (task.totalPausedMs ?? 0)),
  )
  const tokenCount = task.progress?.tokenCount
  return (
    <Box>
      <Text color={isSelected ? 'suggestion' : undefined}>
        {isSelected ? `${figures.pointer} ` : '  '}
        <Text color="success">{PLAY_ICON}</Text>{' '}
        <Text bold>{name || task.agentType}</Text>
        {name && <Text dimColor> · {task.agentType}</Text>}
        <Text dimColor> · {summary}</Text>
        <Text dimColor> · {elapsed}</Text>
        {tokenCount !== undefined && tokenCount > 0 && (
          <Text dimColor> · {formatNumber(tokenCount)} tokens</Text>
        )}
        {isSelected && <Text dimColor> · x to stop</Text>}
      </Text>
    </Box>
  )
}

function CompletedAgentRow({
  task,
  isSelected,
  name,
}: AgentRowProps): React.ReactNode {
  return (
    <Box>
      <Text
        color={isSelected ? 'suggestion' : undefined}
        dimColor={!isSelected}
      >
        {isSelected ? `${figures.pointer} ` : '  '}
        <StatusIcon
          status={task.status === 'completed' ? 'success' : 'error'}
          withSpace
        />
        <Text bold>{name || task.agentType}</Text>
        <Text dimColor> · {getFinishedSummary(task)}</Text>
      </Text>
    </Box>
  )
}
