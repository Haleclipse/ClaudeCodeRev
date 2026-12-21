import { createSignal } from '../../utils/signal.js'

/** Sources of pending requests for user input, highest priority first. */
const NEEDS_INPUT_PRIORITY = [
  'sandbox',
  'permission',
  'hook-prompt',
  'worker-sandbox',
  'elicitation',
] as const

export type NeedsInputSlot = (typeof NEEDS_INPUT_PRIORITY)[number]

/**
 * What the session needs from the user ("approve Bash", "answer question",
 * "allow network: <host>", ...), or null when nothing is pending. Each source
 * writes its own slot; the highest-priority non-empty text is emitted, only
 * when it changes.
 */
export const needsInputSignal = (() => {
  const changed = createSignal<[text: string | null]>()
  const slots: Record<NeedsInputSlot, string | null> = {
    sandbox: null,
    permission: null,
    'hook-prompt': null,
    'worker-sandbox': null,
    elicitation: null,
  }
  let current: string | null = null

  function publish(): void {
    let next: string | null = null
    for (const slot of NEEDS_INPUT_PRIORITY) {
      if (slots[slot]) {
        next = slots[slot]
        break
      }
    }
    if (next === current) return
    current = next
    changed.emit(next)
  }

  return {
    subscribe: changed.subscribe,
    emit(text: string | null, slot: NeedsInputSlot = 'permission'): void {
      if (slots[slot] === text) return
      slots[slot] = text
      publish()
    },
  }
})()
