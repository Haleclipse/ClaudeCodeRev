import type { Key } from '../ink/events/input-event.js'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'

/** KeyboardEvent.name values → the Key flag they set */
const KEY_FLAG_BY_NAME: Record<string, string> = {
  up: 'upArrow',
  down: 'downArrow',
  left: 'leftArrow',
  right: 'rightArrow',
  pagedown: 'pageDown',
  pageup: 'pageUp',
  wheelup: 'wheelUp',
  wheeldown: 'wheelDown',
  home: 'home',
  end: 'end',
  return: 'return',
  escape: 'escape',
  tab: 'tab',
  backspace: 'backspace',
  delete: 'delete',
}

/**
 * Convert a DOM-style keydown event into the legacy useInput (input, key)
 * pair, so the same chord resolution can run on both paths.
 */
export function eventToInput(event: KeyboardEvent): {
  input: string
  key: Key
} {
  const flag = KEY_FLAG_BY_NAME[event.name]
  const key: Key = {
    upArrow: flag === 'upArrow',
    downArrow: flag === 'downArrow',
    leftArrow: flag === 'leftArrow',
    rightArrow: flag === 'rightArrow',
    pageDown: flag === 'pageDown',
    pageUp: flag === 'pageUp',
    wheelUp: flag === 'wheelUp',
    wheelDown: flag === 'wheelDown',
    home: flag === 'home',
    end: flag === 'end',
    return: flag === 'return',
    escape: flag === 'escape',
    tab: flag === 'tab',
    backspace: flag === 'backspace',
    delete: flag === 'delete',
    ctrl: event.ctrl,
    shift: event.shift,
    fn: event.fn,
    super: event.superKey,
    meta: event.meta || flag === 'escape',
  }
  return {
    input:
      event.name === 'enter'
        ? '\n'
        : [...event.key].length === 1
          ? event.key
          : '',
    key,
  }
}
