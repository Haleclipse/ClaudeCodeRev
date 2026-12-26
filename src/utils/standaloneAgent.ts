/**
 * Standalone agent utilities for sessions with custom names/colors
 *
 * These helpers provide access to standalone agent context (name and color)
 * for sessions that are NOT part of a swarm team. When a session is part
 * of a swarm, these functions return undefined to let swarm context take
 * precedence.
 */

import type { AppState } from '../state/AppStateStore.js'
import { getTeamName } from './teammate.js'

/**
 * Returns the standalone agent name if set and not a swarm teammate.
 * Uses getTeamName() for consistency with isTeammate() swarm detection.
 */
export function getStandaloneAgentName(appState: AppState): string | undefined {
  // If in a team (swarm), don't return standalone name
  if (getTeamName()) {
    return undefined
  }
  return appState.standaloneAgentContext?.name
}

/**
 * Merges a patch into the standalone agent context. Returns the state itself
 * when no patched field differs.
 */
export function mergeStandaloneAgentContext(
  appState: AppState,
  patch: Partial<NonNullable<AppState['standaloneAgentContext']>>,
): AppState {
  const context = appState.standaloneAgentContext
  if (
    !Object.keys(patch).some(
      key =>
        context?.[key as keyof typeof patch] !==
        patch[key as keyof typeof patch],
    )
  ) {
    return appState
  }
  return {
    ...appState,
    standaloneAgentContext: {
      ...context,
      name: context?.name ?? '',
      ...patch,
    },
  }
}
