import type { Message, ProgressMessage } from '../types/message.js'
import {
  getMessagesAfterCompactBoundary,
  upsertMessageByUuid,
} from './messages.js'

/** A single write to a conversation's message list. */
export type MessageOp =
  | { type: 'append'; messages: Message[] }
  | { type: 'replace-all'; messages: Message[] }
  | { type: 'remove-by-uuid'; uuid: Message['uuid'] }
  | {
      type: 'trim-to-last-boundary-and-append'
      message: Message
      includeSnipped: boolean | undefined
    }
  | { type: 'replace-last-ephemeral-progress'; message: ProgressMessage }
  | { type: 'append-or-move-by-uuid'; message: Message }
  | { type: 'update'; updater: (messages: Message[]) => Message[] }

export function applyMessageOp(messages: Message[], op: MessageOp): Message[] {
  switch (op.type) {
    case 'append':
      return op.messages.length === 0
        ? messages
        : [...messages, ...op.messages]
    case 'replace-all':
      return op.messages
    case 'remove-by-uuid': {
      const index = messages.findIndex(m => m.uuid === op.uuid)
      if (index === -1) {
        return messages
      }
      const next = messages.slice()
      next.splice(index, 1)
      return next
    }
    case 'trim-to-last-boundary-and-append':
      return [
        ...getMessagesAfterCompactBoundary(messages, {
          includeSnipped: op.includeSnipped,
        }),
        op.message,
      ]
    case 'replace-last-ephemeral-progress': {
      const last = messages.at(-1)
      if (
        last?.type === 'progress' &&
        last.parentToolUseID === op.message.parentToolUseID &&
        last.data.type === op.message.data.type
      ) {
        return messages.with(messages.length - 1, op.message)
      }
      return [...messages, op.message]
    }
    case 'append-or-move-by-uuid':
      return upsertMessageByUuid(messages, op.message)
    case 'update':
      return op.updater(messages)
  }
}
