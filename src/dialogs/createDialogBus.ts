/**
 * Request / reply bus between the callers of requestDialog and the dialog host.
 */
import { createSignal } from '../utils/signal.js'
import { withResolvers } from '../utils/withResolvers.js'

export type DialogRequest = {
  id: string
  kind: string
  payload: unknown
}

export type DialogResponse =
  | { id: string; result: unknown }
  | { id: string; cancelled: true }

export type DialogHandle = {
  id: string
  replied: Promise<DialogResponse>
  /** Replaces the payload of the open dialog; a no-op once it closed. */
  update(payload: unknown): void
}

export function createDialogBus() {
  const requests = createSignal<[request: DialogRequest]>()
  const cancellations = createSignal<[id: string]>()
  const updates = createSignal<[update: { id: string; payload: unknown }]>()
  const pending = new Map<string, (response: DialogResponse) => void>()
  let count = 0
  return {
    subscribe: requests.subscribe,
    onCancel: cancellations.subscribe,
    onUpdate: updates.subscribe,
    reply(response: DialogResponse): void {
      const resolve = pending.get(response.id)
      if (!resolve) return
      pending.delete(response.id)
      resolve(response)
    },
    request(
      { kind, payload }: { kind: string; payload: unknown },
      options?: { signal?: AbortSignal },
    ): DialogHandle {
      count += 1
      const id = `dialog-${count}`
      const { promise, resolve } = withResolvers<DialogResponse>()
      const signal = options?.signal
      if (signal?.aborted) {
        queueMicrotask(() => resolve({ id, cancelled: true }))
        return { id, replied: promise, update: () => {} }
      }
      let onAbort: (() => void) | undefined
      pending.set(id, response => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        resolve(response)
      })
      if (signal) {
        onAbort = () => {
          if (pending.delete(id)) {
            resolve({ id, cancelled: true })
            cancellations.emit(id)
          }
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      requests.emit({ id, kind, payload })
      return {
        id,
        replied: promise,
        update: nextPayload => {
          if (pending.has(id)) updates.emit({ id, payload: nextPayload })
        },
      }
    },
  }
}

export type DialogBus = ReturnType<typeof createDialogBus>
