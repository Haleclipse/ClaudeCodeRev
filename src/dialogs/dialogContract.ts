/**
 * Dialog contracts and the request factory over the dialog bus.
 */
import type { z } from 'zod/v4'
import type { DialogBus } from './createDialogBus.js'

export type DialogContract<Payload, Result> = {
  kind: string
  payload: () => z.ZodType<Payload>
  result: () => z.ZodType<Result>
  /** Answer used when the request cannot be made or is cancelled. */
  default: Result
}

export type RequestDialog = <Payload, Result>(
  contract: DialogContract<Payload, Result>,
  payload: Payload | AsyncIterable<Payload>,
  options?: { signal?: AbortSignal },
) => Promise<Result>

/** Declares a dialog contract. */
export function defineDialogContract<Payload, Result>(
  contract: DialogContract<Payload, Result>,
): DialogContract<Payload, Result> {
  return contract
}

/**
 * The requestDialog of a bus: validates the payload and the answer against the
 * contract and answers with the contract's default when either fails, the
 * request throws or it is cancelled. An async iterable payload opens the dialog
 * with its first value and updates it with the later ones.
 */
export function createRequestDialog(bus: DialogBus): RequestDialog {
  const requestDialog: RequestDialog = async function <Payload, Result>(
    contract: DialogContract<Payload, Result>,
    payload: Payload | AsyncIterable<Payload>,
    options?: { signal?: AbortSignal },
  ): Promise<Result> {
    if (isAsyncIterable(payload)) {
      return requestStreamingDialog(bus, contract, payload, options)
    }
    return requestSingleDialog(bus, contract, payload, options)
  }
  return requestDialog
}

function isAsyncIterable<T>(value: unknown): value is AsyncIterable<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in value
  )
}

async function requestSingleDialog<Payload, Result>(
  bus: DialogBus,
  contract: DialogContract<Payload, Result>,
  payload: Payload,
  options?: { signal?: AbortSignal },
): Promise<Result> {
  const input = contract.payload().safeParse(payload)
  if (!input.success) return contract.default
  let response: Awaited<ReturnType<DialogBus['request']>['replied']>
  try {
    const { replied } = bus.request(
      { kind: contract.kind, payload: input.data },
      options,
    )
    response = await replied
  } catch {
    return contract.default
  }
  if ('cancelled' in response) return contract.default
  const output = contract.result().safeParse(response.result)
  return output.success ? output.data : contract.default
}

async function requestStreamingDialog<Payload, Result>(
  bus: DialogBus,
  contract: DialogContract<Payload, Result>,
  payloads: AsyncIterable<Payload>,
  options?: { signal?: AbortSignal },
): Promise<Result> {
  const iterator = payloads[Symbol.asyncIterator]()
  const first = await iterator.next()
  if (first.done) return contract.default
  const input = contract.payload().safeParse(first.value)
  if (!input.success) {
    iterator.return?.(undefined)
    return contract.default
  }
  // Aborted by the caller's signal or by the iterator failing
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  if (options?.signal) {
    if (options.signal.aborted) controller.abort()
    else options.signal.addEventListener('abort', abort, { once: true })
  }
  const { replied, update } = bus.request(
    { kind: contract.kind, payload: input.data },
    { signal: controller.signal },
  )
  let iteratorError: unknown
  // Pushes the later payloads into the open dialog
  const pump = async (): Promise<void> => {
    try {
      while (!controller.signal.aborted) {
        const next = await iterator.next()
        if (next.done) return
        if (controller.signal.aborted) return
        const parsed = contract.payload().safeParse(next.value)
        if (!parsed.success) continue
        update(parsed.data)
      }
    } catch (error) {
      iteratorError = error
      controller.abort()
    }
  }
  void pump().catch(() => {})
  let response: Awaited<typeof replied>
  try {
    response = await replied
  } finally {
    options?.signal?.removeEventListener('abort', abort)
    iterator.return?.(undefined)
  }
  if (iteratorError !== undefined) throw iteratorError
  if ('cancelled' in response) return contract.default
  const output = contract.result().safeParse(response.result)
  return output.success ? output.data : contract.default
}
