import type { RequestStartEvent, StreamEvent } from '../../types/message.js'
import { COMPACT_EVENT_TYPES, type CompactEvent } from './loopEvents.js'

/**
 * Types of the query() events that carry no conversation message: the API
 * stream and the compaction events
 */
const NON_MESSAGE_EVENT_TYPES = [
  'stream_event',
  'stream_request_start',
  ...COMPACT_EVENT_TYPES,
]
const NON_MESSAGE_EVENT_TYPE_SET = new Set(NON_MESSAGE_EVENT_TYPES)

export function isNonMessageEvent(event: {
  type: string
}): event is StreamEvent | RequestStartEvent | CompactEvent {
  return NON_MESSAGE_EVENT_TYPE_SET.has(event.type)
}
