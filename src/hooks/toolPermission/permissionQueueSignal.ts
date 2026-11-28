import { createSignal } from '../../utils/signal.js'

/**
 * Action label of the permission request at the head of the queue
 * ("approve Bash", "answer question", ...), or null when the queue is empty.
 * Emits only when the label changes.
 */
export const pendingPermissionAction = (() => {
  const changed = createSignal<[action: string | null]>()
  let current: string | null = null
  return {
    subscribe: changed.subscribe,
    emit(action: string | null): void {
      if (action === current) return
      current = action
      changed.emit(action)
    },
  }
})()
