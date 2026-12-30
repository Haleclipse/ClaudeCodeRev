/**
 * Request / reply bus between the callers of requestDialog and the dialog host.
 */
import { createSignal } from '../utils/primitives/signal.js'
import { withResolvers } from '../utils/withResolvers.js'

export type DialogRequest = {
  id: string
  kind: string
  payload: unknown
}

export type DialogResponse =
  | { id: string; result: unknown }
  | { id: string; cancelled: true }

export function createDialogBus() {
  const requests = createSignal<[request: DialogRequest]>()
  const cancellations = createSignal<[id: string]>()
  const pending = new Map<string, (response: DialogResponse) => void>()
  let count = 0
  return {
    subscribe: requests.subscribe,
    onCancel: cancellations.subscribe,
    reply(response: DialogResponse): void {
      const resolve = pending.get(response.id)
      if (!resolve) return
      pending.delete(response.id)
      resolve(response)
    },
    request(
      { kind, payload }: { kind: string; payload: unknown },
      options?: { signal?: AbortSignal },
    ): Promise<DialogResponse> {
      count += 1
      const id = `dialog-${count}`
      const { promise, resolve } = withResolvers<DialogResponse>()
      pending.set(id, resolve)
      const signal = options?.signal
      if (signal) {
        if (signal.aborted) {
          pending.delete(id)
          queueMicrotask(() => resolve({ id, cancelled: true }))
          return promise
        }
        signal.addEventListener(
          'abort',
          () => {
            if (pending.delete(id)) {
              resolve({ id, cancelled: true })
              cancellations.emit(id)
            }
          },
          { once: true },
        )
      }
      requests.emit({ id, kind, payload })
      return promise
    },
  }
}

export type DialogBus = ReturnType<typeof createDialogBus>
