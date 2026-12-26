/** Types of the events query() yields besides conversation messages */
const NON_MESSAGE_EVENT_TYPES = [
  'tombstone',
  'tool_use_summary',
  'stream_event',
  'stream_request_start',
]
const NON_MESSAGE_EVENT_TYPE_SET = new Set(NON_MESSAGE_EVENT_TYPES)

export function isNonMessageEvent(event: { type: string }): boolean {
  return NON_MESSAGE_EVENT_TYPE_SET.has(event.type)
}
