import type { AppState, ReplContext } from './AppStateStore.js'

type SetAppState = (f: (prev: AppState) => AppState) => void

/**
 * Setter for AppState.replContexts, carried on ToolUseContext.setReplContext.
 * Passing undefined removes the entry.
 */
export function createReplContextSetter(
  setAppState: SetAppState,
): (agentId: string, ctx: ReplContext | undefined) => void {
  return (agentId, ctx) => {
    setAppState(prev => {
      if (ctx === undefined) {
        if (!(agentId in prev.replContexts)) return prev
        const { [agentId]: _removed, ...rest } = prev.replContexts
        return { ...prev, replContexts: rest }
      }
      if (prev.replContexts[agentId] === ctx) return prev
      return {
        ...prev,
        replContexts: { ...prev.replContexts, [agentId]: ctx },
      }
    })
  }
}
