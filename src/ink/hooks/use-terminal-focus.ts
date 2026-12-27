import { useContext } from 'react'
import TerminalFocusContext, {
  type TerminalFocusState,
} from '../components/TerminalFocusContext.js'

/**
 * Hook to check if the terminal has focus.
 *
 * Uses DECSET 1004 focus reporting - the terminal sends escape sequences
 * when it gains or loses focus. These are handled automatically
 * by Ink and never reach key handlers.
 *
 * @returns true if the terminal is focused (or focus state is unknown)
 */
export function useTerminalFocus(): boolean {
  const { isTerminalFocused } = useContext(TerminalFocusContext)
  return isTerminalFocused
}

/** The terminal's focus state: 'focused', 'blurred' or, unreported, 'unknown'. */
export function useTerminalFocusState(): TerminalFocusState {
  const { terminalFocusState } = useContext(TerminalFocusContext)
  return terminalFocusState
}
