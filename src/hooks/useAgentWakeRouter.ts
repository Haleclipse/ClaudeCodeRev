import { useEffect, useRef, useSyncExternalStore } from 'react'
import { useClock } from '../ink.js'
import { useAppStateStore } from '../state/appStoreContext.js'
import type { AgentId } from '../types/ids.js'
import type { QueuedCommand } from '../types/textInputTypes.js'
import { logForDebugging } from '../utils/debug.js'
import { logError } from '../utils/log.js'
import {
  getCommandQueueSnapshot,
  remove,
  subscribeToCommandQueue,
} from '../utils/messageQueueManager.js'
import {
  groupParkedAgentNotifications,
  type ParkedAgentNotifications,
} from './agentWakeRouting.js'

const DISPATCH_TIMEOUT_MS = 60000

/**
 * Resumes parked subagents that have task notifications queued for them. The
 * claimed commands leave the queue before `dispatch` is called; an agent whose
 * dispatch is still in flight keeps its new notifications queued.
 */
export function useAgentWakeRouter(
  dispatch: (agentId: AgentId, prompt: string) => Promise<unknown>,
): void {
  const store = useAppStateStore()
  const clock = useClock()
  const queue = useSyncExternalStore(
    subscribeToCommandQueue,
    getCommandQueueSnapshot,
  )
  const inFlightRef = useRef(new Set<AgentId>())
  useEffect(() => {
    if (queue.length === 0) return
    const tasks = store.getState().tasks,
      groups = groupParkedAgentNotifications(queue, tasks)
    if (groups.length === 0) return
    const consumed: QueuedCommand[] = []
    const claimed: ParkedAgentNotifications[] = []
    for (const group of groups) {
      if (inFlightRef.current.has(group.agentId)) continue
      inFlightRef.current.add(group.agentId)
      consumed.push(...group.consumedCommands)
      claimed.push(group)
    }
    if (consumed.length > 0) remove(consumed)
    const inFlight = inFlightRef.current
    for (const group of claimed) {
      const cancel = clock.setTimeout(
        () => releaseStuckDispatch({ agentId: group.agentId, inFlight }),
        DISPATCH_TIMEOUT_MS,
      )
      void dispatch(group.agentId, group.prompt)
        .catch(logError)
        .finally(() => {
          cancel()
          inFlight.delete(group.agentId)
        })
    }
  }, [queue, store, dispatch, clock])
}

// Frees the agent's in-flight slot; the resume itself keeps running
function releaseStuckDispatch(dispatched: {
  agentId: AgentId
  inFlight: Set<AgentId>
}): void {
  logForDebugging(
    `[wakeRouter] dispatch for ${dispatched.agentId} exceeded ${DISPATCH_TIMEOUT_MS}ms; releasing inFlight reservation`,
    { level: 'warn' },
  )
  dispatched.inFlight.delete(dispatched.agentId)
}
