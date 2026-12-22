import type { Message } from '../types/message.js'

/** A single write to a conversation's message list. */
export type MessageOp =
  | { type: 'append'; messages: Message[] }
  | { type: 'replace-all'; messages: Message[] }
  | { type: 'remove-by-uuid'; uuid: Message['uuid'] }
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
    case 'update':
      return op.updater(messages)
  }
}
