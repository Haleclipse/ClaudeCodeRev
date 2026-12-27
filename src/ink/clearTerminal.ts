/**
 * Cross-platform terminal clearing with scrollback support.
 * Detects modern terminals that support ESC[3J for clearing scrollback.
 */

import { terminalCapabilities } from '../utils/terminalCapabilities.js'
import {
  CURSOR_HOME,
  csi,
  cursorDown,
  ERASE_LINE,
  ERASE_SCREEN,
  ERASE_SCROLLBACK,
} from './termio/csi.js'

// HVP (Horizontal Vertical Position) - legacy Windows cursor home
const CURSOR_HOME_WINDOWS = csi(0, 'f')

/**
 * Returns the ANSI escape sequence to clear the terminal including scrollback.
 * Automatically detects terminal capabilities.
 */
export function getClearTerminalSequence(): string {
  if (process.platform === 'win32') {
    if (terminalCapabilities.windowsConsoleSupportsVirtualTerminalSequences()) {
      return ERASE_SCREEN + ERASE_SCROLLBACK + CURSOR_HOME
    } else {
      // Legacy Windows console - can't clear scrollback
      return ERASE_SCREEN + CURSOR_HOME_WINDOWS
    }
  }
  return ERASE_SCREEN + ERASE_SCROLLBACK + CURSOR_HOME
}

/** Clears the screen and homes the cursor, leaving the scrollback alone. */
export function getEraseScreenSequence(): string {
  return ERASE_SCREEN + CURSOR_HOME
}

/**
 * Erases the viewport row by row and returns the cursor home. The terminal
 * scrollback is left alone.
 */
export function eraseViewportInPlace(rows: number): string {
  return CURSOR_HOME + (ERASE_LINE + cursorDown(1)).repeat(rows) + CURSOR_HOME
}
