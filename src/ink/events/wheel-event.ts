import { TerminalEvent } from './terminal-event.js'

type WheelEventInit = {
  deltaX?: number
  ctrl?: boolean
  shift?: boolean
  meta?: boolean
}

/**
 * Wheel event dispatched through the DOM tree via capture/bubble.
 *
 * Ink dispatches it to the focused element (or the root) for wheelup /
 * wheeldown keys instead of a keydown event. deltaY is +1 for wheeldown
 * and -1 for wheelup.
 */
export class WheelEvent extends TerminalEvent {
  readonly deltaY: number
  readonly deltaX: number
  readonly ctrl: boolean
  readonly shift: boolean
  readonly meta: boolean

  constructor(deltaY: number, init: WheelEventInit) {
    super('wheel', { bubbles: true, cancelable: true })
    this.deltaY = deltaY
    this.deltaX = init.deltaX ?? 0
    this.ctrl = init.ctrl ?? false
    this.shift = init.shift ?? false
    this.meta = init.meta ?? false
  }
}
