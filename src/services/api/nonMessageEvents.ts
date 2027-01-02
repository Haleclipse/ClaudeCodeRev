import type { HostEvent, ToolEvent } from '../../Tool.js'
import type { ConversationResetEvent, HintClearsEvent } from '../../Tool.js'
import type {
  Message,
  RequestStartEvent,
  StreamEvent,
  TombstoneMessage,
  ToolUseSummaryMessage,
} from '../../types/message.js'
import {
  COMPACT_EVENT_TYPES,
  type CompactEvent,
  type ResponseLengthEvent,
} from './loopEvents.js'

/**
 * Types of the query() events that carry no conversation message: the API
 * stream, the response length changes and the compaction events
 */
const NON_MESSAGE_EVENT_TYPES = [
  'stream_event',
  'stream_request_start',
  'response_length',
  ...COMPACT_EVENT_TYPES,
]
const NON_MESSAGE_EVENT_TYPE_SET = new Set(NON_MESSAGE_EVENT_TYPES)

export function isNonMessageEvent(event: {
  type: string
}): event is
  | StreamEvent
  | RequestStartEvent
  | CompactEvent
  | ResponseLengthEvent {
  return NON_MESSAGE_EVENT_TYPE_SET.has(event.type)
}

/** Every event a query() stream yields */
type QueryEvent =
  | Message
  | TombstoneMessage
  | StreamEvent
  | RequestStartEvent
  | ToolUseSummaryMessage
  | CompactEvent
  | ResponseLengthEvent
  | ToolEvent
  | HostEvent
  | ConversationResetEvent
  | HintClearsEvent

/** The event types of the query() stream that are conversation messages */
type ConversationMessageType =
  | 'user'
  | 'assistant'
  | 'attachment'
  | 'progress'
  | 'system'

/**
 * Whether an event of the query() stream is something other than a
 * conversation message
 */
export function isControlEvent(
  event: QueryEvent,
): event is Exclude<QueryEvent, { type: ConversationMessageType }> {
  if (isNonMessageEvent(event)) return true
  switch (event.type) {
    case 'tombstone':
    case 'tool_use_summary':
    case 'notification':
    case 'set_expanded_view':
    case 'post_turn_summary':
    case 'active_goal':
    case 'set_in_progress_tool_use_ids':
    case 'conversation_reset':
    case 'hint_clears':
    case 'interruptible_tool_in_progress':
    case 'api_metrics':
    case 'os_notification':
    case 'open_message_selector':
    case 'apply_flag_settings':
    case 'command_lifecycle':
      return true
    case 'user':
    case 'assistant':
    case 'attachment':
    case 'progress':
    case 'system':
      return false
    default: {
      // Message['type'] also lists types that no stream yields
      const _other = event as { type: Message['type'] }
      return false
    }
  }
}
