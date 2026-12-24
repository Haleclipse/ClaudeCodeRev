/**
 * CoordinatorTaskPanel — Steerable list of background agents.
 *
 * Renders below the prompt input footer whenever local_agent tasks exist.
 * Visibility is driven by evictAfter: undefined (running/retained) shows
 * always; a timestamp shows until passed. Enter to view/steer, x to dismiss.
 */

import figures from 'figures'
import * as React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { BLACK_CIRCLE } from '../constants/figures.js'
import { stringWidth } from '../ink/stringWidth.js'
import { Ansi, Box, Text } from '../ink.js'
import { useShortcutDisplay } from '../keybindings/useShortcutDisplay.js'
import type { AppState } from '../state/AppStateStore.js'
import { useAppState, useSetAppState } from '../state/appStoreContext.js'
import {
  enterTeammateView,
  exitTeammateView,
} from '../state/teammateViewHelpers.js'
import { useTaskRegistry } from '../state/useTaskRegistry.js'
import {
  isPanelAgentTask,
  type LocalAgentTaskState,
} from '../tasks/LocalAgentTask/LocalAgentTask.js'
import type { TaskStatus } from '../Task.js'
import { isAgentPanelEnabled } from '../utils/agentPanelEnabled.js'
import { count } from '../utils/array.js'
import { formatDuration, formatNumber } from '../utils/format.js'
import { SUBAGENT_STATUS_LINE_COLUMN_RESERVE } from '../utils/subagentStatusLine.js'
import { Byline } from './design-system/Byline.js'
import { KeyboardShortcutHint } from './design-system/KeyboardShortcutHint.js'
import { isTerminalStatus } from './tasks/taskStatusUtils.js'

/**
 * Which panel-managed tasks currently have a visible row.
 * Presence in AppState.tasks IS visibility — the 1s tick in
 * CoordinatorTaskPanel evicts tasks past their evictAfter deadline. The
 * evictAfter !== 0 check handles immediate dismiss (x key) without making
 * the filter time-dependent. Shared by panel render, useCoordinatorTaskCount,
 * and index resolvers so the math can't drift.
 */
export function getVisibleAgentTasks(
  tasks: AppState['tasks'],
): LocalAgentTaskState[] {
  return Object.values(tasks)
    .filter(
      (t): t is LocalAgentTaskState =>
        isPanelAgentTask(t) && t.evictAfter !== 0,
    )
    .sort((a, b) => a.startTime - b.startTime)
}

/**
 * Visible agent tasks minus those whose subagentStatusLine decoration is the
 * empty string (an empty decoration hides the row).
 */
export function getDisplayedAgentTasks(
  tasks: AppState['tasks'],
  taskDecorations: AppState['taskDecorations'],
): LocalAgentTaskState[] {
  return getVisibleAgentTasks(tasks).filter(
    t => taskDecorations[t.id]?.content !== '',
  )
}

/**
 * Keep a footer selection on the same agent row when the visible rows change.
 * Index 0 is the main row; agent rows start at 1. Walks back from the
 * previously selected row to the nearest id still present and returns its new
 * position, or 0 when none remain.
 */
export function remapSelectedIndex(
  index: number,
  prevIds: string[],
  ids: string[],
): number {
  if (index < 1) return index
  for (let i = Math.min(index, prevIds.length) - 1; i >= 0; i--) {
    const next = ids.indexOf(prevIds[i]!)
    if (next !== -1) return next + 1
  }
  return 0
}

function getStatusColor(
  status: TaskStatus,
): 'success' | 'error' | 'inactive' | undefined {
  switch (status) {
    case 'completed':
      return 'success'
    case 'failed':
      return 'error'
    case 'killed':
      return 'inactive'
    default:
      return undefined
  }
}

/** The right-hand column of an agent row: elapsed time, tokens, queue depth. */
function getRowStatus(task: LocalAgentTaskState, now: number) {
  const isRunning = !isTerminalStatus(task.status)
  const pausedMs = task.totalPausedMs ?? 0
  const elapsedMs = Math.max(
    0,
    isRunning
      ? now - task.startTime - pausedMs
      : (task.endTime ?? task.startTime) - task.startTime - pausedMs,
  )
  const tokenCount = task.progress?.tokenCount

  // Derive direction arrow from activity state, same logic as Spinner
  const arrow = task.progress?.lastActivity
    ? figures.arrowDown
    : figures.arrowUp

  const tokenText =
    tokenCount !== undefined && tokenCount > 0
      ? ` · ${arrow} ${formatNumber(tokenCount)} tokens`
      : ''

  const queuedCount = task.pendingMessages.length
  return {
    elapsed: formatDuration(elapsedMs),
    tokenText,
    queuedText: queuedCount > 0 ? ` · ${queuedCount} queued` : '',
    queuedCount,
  }
}

export function CoordinatorTaskPanel(): React.ReactNode {
  const tasks = useAppState(s => s.tasks)
  const taskDecorations = useAppState(s => s.taskDecorations)
  const viewingAgentTaskId = useAppState(s => s.viewingAgentTaskId)
  const agentNameRegistry = useAppState(s => s.agentNameRegistry)
  const coordinatorTaskIndex = useAppState(s => s.coordinatorTaskIndex)
  const tasksSelected = useAppState(s => s.footerSelection === 'tasks')
  const selectedIndex = tasksSelected ? coordinatorTaskIndex : undefined
  const setAppState = useSetAppState()
  const taskRegistry = useTaskRegistry()
  const killAgentsShortcut = useShortcutDisplay(
    'chat:killAgents',
    'Chat',
    'ctrl+x ctrl+k',
  )

  const visibleTasks = getDisplayedAgentTasks(tasks, taskDecorations)
  const hasTasks = Object.values(tasks).some(isPanelAgentTask)

  // 1s tick: evict tasks past their deadline, and re-render for elapsed time
  // while some panel task has not reached a terminal status.
  // The eviction deletes from prev.tasks, which makes useCoordinatorTaskCount
  // (and other consumers) see the updated count without their own tick.
  const tasksRef = useRef(tasks)
  tasksRef.current = tasks
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!hasTasks) return
    const interval = setInterval(
      (tasksRef, taskRegistry, setTick) => {
        const now = Date.now()
        let hasActive = false
        for (const t of Object.values(tasksRef.current)) {
          if (!isPanelAgentTask(t)) continue
          if ((t.evictAfter ?? Infinity) <= now) {
            taskRegistry.evictTerminal(t.id)
          } else if (!isTerminalStatus(t.status)) {
            hasActive = true
          }
        }
        if (hasActive) setTick((prev: number) => prev + 1)
      },
      1000,
      tasksRef,
      taskRegistry,
      setTick,
    )
    return () => clearInterval(interval)
  }, [hasTasks, taskRegistry])
  const nameByAgentId = useMemo(() => {
    const inv = new Map<string, string>()
    for (const [n, id] of agentNameRegistry) inv.set(id, n)
    return inv
  }, [agentNameRegistry])

  if (visibleTasks.length === 0) {
    return null
  }

  // Column widths only count rows without a decoration.
  const undecorated = visibleTasks.filter(
    t => taskDecorations[t.id]?.content === undefined,
  )
  const labelWidth = Math.min(
    24,
    Math.max(
      4,
      ...undecorated.map(t =>
        stringWidth(nameByAgentId.get(t.id) ?? t.agentType),
      ),
    ),
  )
  const now = Date.now()
  const rowStatuses = visibleTasks.map(t => getRowStatus(t, now))
  const statusWidth = Math.max(
    0,
    ...rowStatuses.map((s, i) =>
      taskDecorations[visibleTasks[i]!.id]?.content === undefined
        ? stringWidth(s.elapsed + s.tokenText + s.queuedText)
        : 0,
    ),
  )
  const selectedTask =
    selectedIndex !== undefined && selectedIndex > 0
      ? visibleTasks[selectedIndex - 1]
      : undefined
  const unfinishedCount = count(
    visibleTasks,
    t => !isTerminalStatus(t.status),
  )
  const hint = selectedTask ? (
    <Byline>
      <KeyboardShortcutHint chord="enter" action="view" />
      <KeyboardShortcutHint
        chord="x"
        action={isTerminalStatus(selectedTask.status) ? 'clear' : 'stop'}
      />
      {unfinishedCount > 1 && (
        <KeyboardShortcutHint
          chord={killAgentsShortcut}
          action="stop all agents"
          format={{ keyCase: 'lower' }}
        />
      )}
    </Byline>
  ) : (
    <Byline>
      <KeyboardShortcutHint chord={['up', 'down']} action="select" />
      <KeyboardShortcutHint chord="enter" action="view" />
    </Byline>
  )

  return (
    <Box flexDirection="column" marginTop={1}>
      <MainLine
        isSelected={selectedIndex === 0}
        isViewed={viewingAgentTaskId === undefined}
        hint={hint}
        labelWidth={labelWidth}
        onClick={() => exitTeammateView(setAppState)}
      />
      {visibleTasks.map((task, i) => (
        <AgentLine
          key={task.id}
          task={task}
          name={nameByAgentId.get(task.id)}
          decoration={taskDecorations[task.id]}
          isSelected={selectedIndex === i + 1}
          isViewed={viewingAgentTaskId === task.id}
          labelWidth={labelWidth}
          statusWidth={statusWidth}
          statusParts={rowStatuses[i]!}
          onClick={() => enterTeammateView(task.id, setAppState)}
        />
      ))}
    </Box>
  )
}

/**
 * Returns the number of visible coordinator tasks (for selection bounds).
 * The panel's 1s tick evicts expired tasks from prev.tasks, so this count
 * stays accurate without needing its own tick.
 */
export function useCoordinatorTaskCount(): number {
  const tasks = useAppState(s => s.tasks)
  const taskDecorations = useAppState(s => s.taskDecorations)
  return useMemo(() => {
    if (!isAgentPanelEnabled()) return 0
    const count = getDisplayedAgentTasks(tasks, taskDecorations).length
    return count > 0 ? count + 1 : 0
  }, [tasks, taskDecorations])
}

function MainLine({
  isSelected,
  isViewed,
  hint,
  labelWidth,
  onClick,
}: {
  isSelected?: boolean
  isViewed?: boolean
  hint: React.ReactNode
  labelWidth: number
  onClick: () => void
}): React.ReactNode {
  const [hover, setHover] = useState(false)
  const prefix = isSelected || hover ? figures.pointer + ' ' : '  '
  const bullet = isViewed ? BLACK_CIRCLE : figures.circle
  return (
    <Box
      justifyContent="space-between"
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <Box
        width={labelWidth + SUBAGENT_STATUS_LINE_COLUMN_RESERVE}
        flexShrink={0}
      >
        <Text dimColor={!isSelected && !isViewed && !hover} bold={isViewed}>
          {prefix}
          {bullet} main
        </Text>
      </Box>
      <Text dimColor>{hint}</Text>
    </Box>
  )
}

type AgentLineProps = {
  task: LocalAgentTaskState
  name?: string
  decoration?: AppState['taskDecorations'][string]
  labelWidth: number
  statusWidth: number
  statusParts: ReturnType<typeof getRowStatus>
  isSelected?: boolean
  isViewed?: boolean
  onClick: () => void
}

function AgentLine({
  task,
  name,
  decoration,
  labelWidth,
  statusWidth,
  statusParts,
  isSelected,
  isViewed,
  onClick,
}: AgentLineProps): React.ReactNode {
  const [hover, setHover] = useState(false)
  const { elapsed, tokenText, queuedText, queuedCount } = statusParts

  // Precedence: AI summary > static description (no tool-call activity noise)
  const displayDescription = task.progress?.summary || task.description

  const highlighted = isSelected || hover
  const prefix = highlighted ? figures.pointer + ' ' : '  '
  const bullet = isViewed ? BLACK_CIRCLE : figures.circle
  const color = getStatusColor(task.status)
  const dim = !highlighted && !isViewed
  const marker = (
    <>
      <Text dimColor={dim} bold={isViewed}>
        {prefix}
      </Text>
      <Text color={color} dimColor={!color && dim} bold={isViewed}>
        {bullet}{' '}
      </Text>
    </>
  )

  if (decoration?.content !== undefined) {
    return (
      <Box
        onClick={onClick}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
      >
        <Box width={SUBAGENT_STATUS_LINE_COLUMN_RESERVE} flexShrink={0}>
          {marker}
        </Box>
        <Box flexGrow={1} width={0}>
          <Text dimColor={dim} bold={isViewed} wrap="truncate">
            <Ansi>{decoration.content}</Ansi>
          </Text>
        </Box>
      </Box>
    )
  }

  return (
    <Box
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <Box width={SUBAGENT_STATUS_LINE_COLUMN_RESERVE} flexShrink={0}>
        {marker}
      </Box>
      <Box width={labelWidth} flexShrink={0}>
        <Text
          bold={!!name || isViewed}
          dimColor={!name && dim}
          wrap="truncate"
        >
          {name ?? task.agentType}
        </Text>
      </Box>
      <Box flexGrow={1} width={0} paddingLeft={2}>
        <Text dimColor={dim} bold={isViewed} wrap="truncate">
          {displayDescription}
        </Text>
      </Box>
      <Box
        minWidth={statusWidth}
        flexShrink={0}
        marginLeft={1}
        justifyContent="flex-end"
      >
        <Text dimColor={dim} bold={isViewed}>
          {elapsed}
          {tokenText}
          {queuedCount > 0 && <Text color="warning">{queuedText}</Text>}
        </Text>
      </Box>
    </Box>
  )
}
