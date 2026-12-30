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
  payload: Payload,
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
 * request throws or it is cancelled.
 */
export function createRequestDialog(bus: DialogBus): RequestDialog {
  const requestDialog: RequestDialog = async function <Payload, Result>(
    contract: DialogContract<Payload, Result>,
    payload: Payload,
    options?: { signal?: AbortSignal },
  ): Promise<Result> {
    const input = contract.payload().safeParse(payload)
    if (!input.success) return contract.default
    let response: Awaited<ReturnType<DialogBus['request']>>
    try {
      response = await bus.request(
        { kind: contract.kind, payload: input.data },
        options,
      )
    } catch {
      return contract.default
    }
    if ('cancelled' in response) return contract.default
    const output = contract.result().safeParse(response.result)
    return output.success ? output.data : contract.default
  }
  return requestDialog
}
