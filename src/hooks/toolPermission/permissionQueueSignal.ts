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

/** A question the session is waiting on, with its choices. */
export type PendingQuestion = {
  question: string
  options: { label: string; description: string }[]
}

/** A pending request: its one-line text and, for questions, the choices. */
export type PendingAction = { text: string; questions?: PendingQuestion[] }

/**
 * What the session needs from the user ("approve Bash", "answer question",
 * "allow network: <host>", ...), or null when nothing is pending. Each source
 * writes its own slot (a string stands for `{ text }`); the highest-priority
 * non-empty slot is emitted, only when its text changes.
 */
export const needsInputSignal = (() => {
  const changed = createSignal<[action: PendingAction | null]>()
  const slots: Record<NeedsInputSlot, PendingAction | null> = {
    sandbox: null,
    permission: null,
    'hook-prompt': null,
    'worker-sandbox': null,
    elicitation: null,
  }
  let current: PendingAction | null = null

  function publish(): void {
    let next: PendingAction | null = null
    for (const slot of NEEDS_INPUT_PRIORITY) {
      const pending = slots[slot]
      if (pending) {
        next = pending
        break
      }
    }
    if (next?.text === current?.text) return
    current = next
    changed.emit(next)
  }

  return {
    subscribe: changed.subscribe,
    emit(
      action: string | PendingAction | null,
      slot: NeedsInputSlot = 'permission',
    ): void {
      const pending =
        action === null
          ? null
          : typeof action === 'string'
            ? { text: action }
            : action
      if (slots[slot]?.text === pending?.text) return
      slots[slot] = pending
      publish()
    },
  }
})()
