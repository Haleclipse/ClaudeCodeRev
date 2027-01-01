import type { Key } from '../ink/events/key.js'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'

/** KeyboardEvent.name values → the Key flag they set */
const KEY_FLAG_BY_NAME: Record<string, string> = {
  up: 'upArrow',
  down: 'downArrow',
  left: 'leftArrow',
  right: 'rightArrow',
  pagedown: 'pageDown',
  pageup: 'pageUp',
  home: 'home',
  end: 'end',
  return: 'return',
  escape: 'escape',
  tab: 'tab',
  backspace: 'backspace',
  delete: 'delete',
}

/**
 * Convert a DOM-style keydown event into the (input, key) pair that useInput
 * handlers take.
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
    wheelUp: false,
    wheelDown: false,
    home: flag === 'home',
    end: flag === 'end',
    return: flag === 'return',
    escape: flag === 'escape',
    tab: flag === 'tab',
    backspace: flag === 'backspace',
    delete: flag === 'delete',
    ctrl: event.ctrl,
    shift: event.shift,
    super: event.superKey,
    meta: event.meta,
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

/** What chord resolution reads of a key: a KeyboardEvent has these fields */
export type KeystrokeEvent = Pick<
  KeyboardEvent,
  'name' | 'key' | 'ctrl' | 'shift' | 'meta' | 'superKey'
>

/**
 * The (input, key) pair of a useInput handler as a key event.
 */
export function inputToEvent(input: string, key: Key): KeystrokeEvent {
  let name = ''
  if (key.escape) name = 'escape'
  else if (key.return) name = 'return'
  else if (key.tab) name = 'tab'
  else if (key.backspace) name = 'backspace'
  else if (key.delete) name = 'delete'
  else if (key.upArrow) name = 'up'
  else if (key.downArrow) name = 'down'
  else if (key.leftArrow) name = 'left'
  else if (key.rightArrow) name = 'right'
  else if (key.pageUp) name = 'pageup'
  else if (key.pageDown) name = 'pagedown'
  else if (key.wheelUp) name = 'wheelup'
  else if (key.wheelDown) name = 'wheeldown'
  else if (key.home) name = 'home'
  else if (key.end) name = 'end'
  else if (input === '\n') name = 'enter'
  return {
    name,
    key: input,
    ctrl: key.ctrl,
    shift: key.shift,
    meta: key.meta,
    superKey: key.super,
  }
}
