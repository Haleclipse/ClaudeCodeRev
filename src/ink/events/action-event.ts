import type { KeyboardEvent } from './keyboard-event.js'
import { TerminalEvent } from './terminal-event.js'
import type { WheelEvent } from './wheel-event.js'

/** The key or wheel event an action came from, and how it was resolved. */
type ActionEventInit = {
  sourceEvent?: KeyboardEvent | WheelEvent
  isChordCompletion?: boolean
  origin?: 'single' | 'chord' | 'wheel'
}

/**
 * A keybinding action dispatched through the DOM tree via capture/bubble, to
 * the onAction handlers of Box.
 */
export class ActionEvent extends TerminalEvent {
  readonly action: string
  readonly sourceEvent: KeyboardEvent | WheelEvent | null
  readonly isChordCompletion: boolean
  readonly origin: 'single' | 'chord' | 'wheel'

  constructor(action: string, init?: ActionEventInit) {
    super('action', { bubbles: true, cancelable: true })
    this.action = action
    this.sourceEvent = init?.sourceEvent ?? null
    this.isChordCompletion = init?.isChordCompletion ?? false
    this.origin = init?.origin ?? 'single'
  }

  /** Handled: no other element gets the action, and the source event is consumed. */
  override consume(): void {
    this.stopPropagation()
    this.sourceEvent?.preventDefault()
    this.sourceEvent?.stopImmediatePropagation()
  }

  get consumed(): boolean {
    return this._isPropagationStopped()
  }
}
