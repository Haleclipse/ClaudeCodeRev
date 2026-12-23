import {
  hasUsedBackslashReturn,
  isShiftEnterKeyBindingInstalled,
} from '../../commands/terminalSetup/terminalSetup.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { env } from '../../utils/env.js'
import { getConfigSetting } from '../../utils/settings/configSettings.js'

/**
 * Helper function to check if vim mode is currently enabled
 * @returns boolean indicating if vim mode is active
 */
export function isVimModeEnabled(): boolean {
  return getConfigSetting('editorMode', 'normal').value === 'vim'
}

export function getNewlineInstructions(): string {
  // Apple Terminal on macOS uses native modifier key detection for Shift+Enter
  if (env.terminal === 'Apple_Terminal' && process.platform === 'darwin') {
    return 'shift + ⏎ for newline'
  }

  // For iTerm2 and VSCode, show Shift+Enter instructions if installed
  if (isShiftEnterKeyBindingInstalled()) {
    return 'shift + ⏎ for newline'
  }

  // Otherwise show backslash+return instructions
  return hasUsedBackslashReturn()
    ? '\\⏎ for newline'
    : 'backslash (\\) + return (⏎) for newline'
}

// Special key names: a keystroke whose text is one of these is not typed text.
const NON_TEXT_KEY_NAMES = new Set([
  'escape',
  'return',
  'enter',
  'tab',
  'backspace',
  'delete',
  'up',
  'down',
  'left',
  'right',
  'pageup',
  'pagedown',
  'home',
  'end',
  'insert',
  'clear',
  'center',
  'undefined',
  'mouse',
  'f1',
  'f2',
  'f3',
  'f4',
  'f5',
  'f6',
  'f7',
  'f8',
  'f9',
  'f10',
  'f11',
  'f12',
])

/**
 * True when the keystroke is a printable character that does not begin
 * with whitespace — i.e., a normal letter/digit/symbol the user typed.
 * Used to gate the lazy space inserted after an image pill.
 */
export function isNonSpacePrintable(
  input: string,
  key: KeyboardEvent,
): boolean {
  if (key.ctrl || key.meta) return false
  if (NON_TEXT_KEY_NAMES.has(input)) return false
  return input.length > 0 && !/^\s/.test(input)
}

/**
 * True when the text starts with one of `.,?!:;)]`.
 */
export function startsWithClosingPunct(input: string): boolean {
  return input.length > 0 && '.,?!:;)]'.includes(input.charAt(0))
}
