import type { AppState } from '../../state/AppStateStore.js'
import {
  AGENT_COLORS,
  type AgentColorName,
} from '../../tools/AgentTool/agentColorManager.js'

type SetAppState = (f: (prev: AppState) => AppState) => void

/**
 * Teammate color assignments in AppState.teammateColors, for
 * ToolUseContext.teammateColors. Colors are assigned in round-robin order.
 */
export type TeammateColors = {
  assign(teammateId: string): AgentColorName
  get(teammateId: string): AgentColorName | undefined
  clear(): void
}

export function createTeammateColors(
  getAppState: () => AppState,
  setAppState: SetAppState,
): TeammateColors {
  return {
    assign(teammateId) {
      const state = getAppState().teammateColors
      const existing = state.assignments.get(teammateId)
      if (existing) return existing
      const color = AGENT_COLORS[state.index % AGENT_COLORS.length]!
      setAppState(prev => {
        if (prev.teammateColors.assignments.has(teammateId)) return prev
        const assignments = new Map(prev.teammateColors.assignments)
        assignments.set(teammateId, color)
        return {
          ...prev,
          teammateColors: {
            assignments,
            index: prev.teammateColors.index + 1,
          },
        }
      })
      return color
    },
    get(teammateId) {
      return getAppState().teammateColors.assignments.get(teammateId)
    },
    clear() {
      setAppState(prev =>
        prev.teammateColors.assignments.size === 0 &&
        prev.teammateColors.index === 0
          ? prev
          : {
              ...prev,
              teammateColors: { assignments: new Map(), index: 0 },
            },
      )
    },
  }
}

/**
 * TeammateColors without AppState, for stub ToolUseContexts.
 */
export const NOOP_TEAMMATE_COLORS: TeammateColors = {
  assign: () => AGENT_COLORS[0]!,
  get: () => undefined,
  clear() {},
}
