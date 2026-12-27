/**
 * Stream-json input that comes from the user: user-originated messages and the
 * answers to requests that ask the user. These update the last interaction
 * time.
 */

import { updateLastInteractionTime } from '../bootstrap/state.js'
import type { SDKControlRequest } from '../entrypoints/sdk/controlTypes.js'

/** Control request subtypes sent for a user action */
const USER_ACTION_REQUEST_SUBTYPES = new Set([
  'interrupt',
  'set_permission_mode',
  'set_model',
  'set_max_thinking_tokens',
  'set_color',
  'mcp_toggle',
  'message_rated',
])

/** Control requests sent to the SDK host that the user answers */
const USER_DIALOG_REQUEST_SUBTYPES = new Set([
  'can_use_tool',
  'request_user_dialog',
  'elicitation',
])

export function recordUserActivity(): void {
  updateLastInteractionTime(true)
}

/** Whether an incoming message is a user action */
export function isUserActionMessage(message: {
  type: string
  request?: { subtype: string }
}): boolean {
  switch (message.type) {
    case 'user':
    case 'bash_command':
      return true
    case 'control_request':
      return USER_ACTION_REQUEST_SUBTYPES.has(message.request!.subtype)
    default:
      return false
  }
}

/** Whether the answer to a sent control request is a user action */
export function isUserDialogRequest(request: SDKControlRequest): boolean {
  return USER_DIALOG_REQUEST_SUBTYPES.has(
    (request.request as { subtype: string }).subtype,
  )
}
