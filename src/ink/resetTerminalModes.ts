import { writeSync } from 'fs'
import { isProgressReportingAvailable } from './terminal.js'
import {
  DISABLE_KITTY_KEYBOARD,
  DISABLE_MODIFY_OTHER_KEYS,
  RESET_SCROLL_REGION,
} from './termio/csi.js'
import { DBP, DFE, DTN, SHOW_CURSOR } from './termio/dec.js'
import {
  CLEAR_ITERM2_PROGRESS,
  CLEAR_TAB_STATUS,
  supportsTabStatus,
  wrapForMultiplexer,
} from './termio/osc.js'

/* eslint-disable custom-rules/no-sync-fs -- used while the process is exiting; async writes would be dropped */
/**
 * Turn off the terminal modes the app turns on, writing synchronously to fd 1.
 * The sequences are sent unconditionally: terminal detection may not work
 * (tmux, screen) and they are no-ops on terminals that don't support them.
 * The progress clear is the exception: a terminal without progress reporting
 * may show OSC 9 as a notification.
 */
export function resetTerminalModes(): void {
  // Disable extended key reporting — always send both since terminals
  // silently ignore whichever they don't implement
  writeSync(1, DISABLE_MODIFY_OTHER_KEYS)
  writeSync(1, DISABLE_KITTY_KEYBOARD)
  // Disable focus events (DECSET 1004)
  writeSync(1, DFE)
  // Disable theme-change notifications (DECSET 2031)
  writeSync(1, DTN)
  // Disable bracketed paste mode
  writeSync(1, DBP)
  // Show cursor
  writeSync(1, SHOW_CURSOR)
  // Reset the scroll region, keeping the cursor where it is
  writeSync(1, '\x1b7' + RESET_SCROLL_REGION + '\x1b8')
  // Clear iTerm2 progress bar - prevents lingering progress indicator
  // that can cause bell sounds when returning to the terminal tab
  if (isProgressReportingAvailable()) writeSync(1, CLEAR_ITERM2_PROGRESS)
  // Clear tab status (OSC 21337) so a stale dot doesn't linger
  if (supportsTabStatus()) writeSync(1, wrapForMultiplexer(CLEAR_TAB_STATUS))
}
/* eslint-enable custom-rules/no-sync-fs */
