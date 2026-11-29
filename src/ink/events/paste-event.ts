import { TerminalEvent } from './terminal-event.js'

/**
 * Paste event dispatched through the DOM tree via capture/bubble.
 *
 * Carries the text of a bracketed paste. Ink dispatches it to the focused
 * element (or the root) instead of a keydown event.
 */
export class PasteEvent extends TerminalEvent {
  readonly text: string

  constructor(text: string) {
    super('paste', { bubbles: true, cancelable: true })
    this.text = text
  }
}
