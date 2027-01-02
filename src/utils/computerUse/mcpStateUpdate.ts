import type { AppState } from '../../state/AppStateStore.js'

type ComputerUseMcpState = AppState['computerUseMcpState']

/**
 * Applies `updater` to the app state's computerUseMcpState; an updater that
 * returns its argument leaves the state object as it is.
 */
export function updateComputerUseMcpState(
  setAppState: (updater: (prev: AppState) => AppState) => void,
  updater: (prev: ComputerUseMcpState) => ComputerUseMcpState,
): void {
  setAppState(prev => {
    const computerUseMcpState = updater(prev.computerUseMcpState)
    if (computerUseMcpState === prev.computerUseMcpState) return prev
    return { ...prev, computerUseMcpState }
  })
}
