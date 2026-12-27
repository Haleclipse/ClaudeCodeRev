import { useEffect, useRef } from 'react'
import { getVisibleAgentTasks } from '../components/CoordinatorAgentStatus.js'
import { useTerminalSize } from './useTerminalSize.js'
import { useClock } from '../ink.js'
import {
  useAppState,
  useAppStateStore,
  useSetAppState,
} from '../state/appStoreContext.js'
import { logForDebugging } from '../utils/debug.js'
import {
  runSubagentStatusLine,
  SUBAGENT_STATUS_LINE_COLUMN_RESERVE,
  type TaskDecorations,
  updateTokenSamples,
} from '../utils/subagentStatusLine.js'

const FIRST_TICK_DELAY_MS = 300
const REFRESH_INTERVAL_MS = 5000

function decorationsEqual(a: TaskDecorations, b: TaskDecorations): boolean {
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (a[key]?.content !== b[key]?.content) return false
  }
  return true
}

/**
 * Runs the subagentStatusLine command for the visible agent tasks and stores
 * the result in AppState.taskDecorations: first run after
 * FIRST_TICK_DELAY_MS, then every REFRESH_INTERVAL_MS, one run at a time.
 * Clears taskDecorations when no command is configured or no tasks remain.
 */
export function useSubagentStatusLine(): void {
  const store = useAppStateStore()
  const setAppState = useSetAppState()
  const hasCommand = useAppState(
    s => s.settings?.subagentStatusLine?.command !== undefined,
  )
  const visibleTaskCount = useAppState(s =>
    hasCommand ? getVisibleAgentTasks(s.tasks).length : 0,
  )
  const { columns } = useTerminalSize()
  const clock = useClock()
  const runningRef = useRef(false)
  const tokenSamplesRef = useRef(new Map<string, number[]>())

  useEffect(() => {
    if (!hasCommand) {
      setAppState(prev =>
        Object.keys(prev.taskDecorations).length === 0
          ? prev
          : { ...prev, taskDecorations: {} },
      )
      return
    }
    let cancelled = false
    const tick = (): void => {
      if (runningRef.current) return
      const state = store.getState()
      const tasks = getVisibleAgentTasks(state.tasks)
      updateTokenSamples(
        tokenSamplesRef.current,
        tasks.map(task => ({
          id: task.id,
          tokenCount: task.progress?.tokenCount ?? 0,
        })),
      )
      if (tasks.length === 0) {
        setAppState(prev =>
          Object.keys(prev.taskDecorations).length === 0
            ? prev
            : { ...prev, taskDecorations: {} },
        )
        return
      }
      runningRef.current = true
      const agentNames = new Map<string, string>()
      for (const [name, agentId] of state.agentNameRegistry) {
        agentNames.set(agentId, name)
      }
      runSubagentStatusLine(
        tasks,
        Math.max(0, columns - SUBAGENT_STATUS_LINE_COLUMN_RESERVE),
        agentNames,
        tokenSamplesRef.current,
      )
        .then(decorations => {
          if (cancelled) return
          setAppState(prev => {
            const visibleIds = new Set(tasks.map(task => task.id))
            const next: TaskDecorations = {}
            for (const [id, decoration] of Object.entries(decorations)) {
              if (visibleIds.has(id)) next[id] = decoration
            }
            return decorationsEqual(prev.taskDecorations, next)
              ? prev
              : { ...prev, taskDecorations: next }
          })
        })
        .catch(error => {
          logForDebugging(`subagentStatusLine tick failed: ${error}`, {
            level: 'error',
          })
        })
        .finally(() => {
          runningRef.current = false
          // Tasks gone while running: run once more to clear.
          if (getVisibleAgentTasks(store.getState().tasks).length === 0) {
            tick()
          }
        })
    }
    if (visibleTaskCount === 0) {
      tick()
      return
    }
    const cancelFirstTick = clock.setTimeout(tick, FIRST_TICK_DELAY_MS)
    let cancelRefresh = clock.setTimeout(function refresh() {
      try {
        tick()
      } finally {
        cancelRefresh = clock.setTimeout(refresh, REFRESH_INTERVAL_MS)
      }
    }, REFRESH_INTERVAL_MS)
    return () => {
      cancelled = true
      cancelFirstTick()
      cancelRefresh()
    }
  }, [hasCommand, visibleTaskCount, columns, store, setAppState, clock])
}
