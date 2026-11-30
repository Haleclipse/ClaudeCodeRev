import type { AppState } from '../state/AppStateStore.js'
import type { AgentId } from '../types/ids.js'

type SetAppState = (f: (prev: AppState) => AppState) => void

/**
 * Agent bookkeeping in AppState, for ToolUseContext.agentLifecycle.
 */
export type AgentLifecycle = {
  markTypeInvoked(agentType: string): void
  registerName(name: string, agentId: AgentId): void
  clearTodos(agentId: string): void
}

export function createAgentLifecycle(
  setAppState: SetAppState,
): AgentLifecycle {
  return {
    markTypeInvoked(agentType) {
      setAppState(prev =>
        prev.agentTypesInvokedThisSession.has(agentType)
          ? prev
          : {
              ...prev,
              agentTypesInvokedThisSession: new Set(
                prev.agentTypesInvokedThisSession,
              ).add(agentType),
            },
      )
    },
    registerName(name, agentId) {
      setAppState(prev => {
        if (prev.agentNameRegistry.get(name) === agentId) return prev
        const next = new Map(prev.agentNameRegistry)
        next.set(name, agentId)
        return { ...prev, agentNameRegistry: next }
      })
    },
    clearTodos(agentId) {
      setAppState(prev => {
        if (!(agentId in prev.todos)) return prev
        const { [agentId]: _removed, ...todos } = prev.todos
        return { ...prev, todos }
      })
    },
  }
}

/**
 * AgentLifecycle that ignores all calls, for stub ToolUseContexts.
 */
export const NOOP_AGENT_LIFECYCLE: AgentLifecycle = {
  markTypeInvoked() {},
  registerName() {},
  clearTodos() {},
}
