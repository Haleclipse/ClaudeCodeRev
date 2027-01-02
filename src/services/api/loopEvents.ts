/**
 * Events that carry the UI and SDK callbacks of compaction and the response
 * length changes through the query() stream, so that its consumers apply them.
 */

import type { SpinnerMode } from '../../components/Spinner/types.js'
import type { SDKStatus } from '../../entrypoints/agentSdkTypes.js'
import type { CompactProgressEvent } from '../../Tool.js'

export type CompactEvent =
  | { type: 'compact_progress'; event: CompactProgressEvent }
  | {
      type: 'sdk_status'
      status: SDKStatus
      metadata?: { compactResult?: 'success' | 'failed'; compactError?: string }
    }
  | { type: 'stream_mode'; mode: SpinnerMode }

/** Response length changes of compaction and of subagents */
export type ResponseLengthEvent =
  | { type: 'response_length'; op: 'reset' }
  | { type: 'response_length'; op: 'add'; delta: number }

/** Types of the compaction events */
export const COMPACT_EVENT_TYPES = [
  'compact_progress',
  'sdk_status',
  'stream_mode',
]
const COMPACT_EVENT_TYPE_SET = new Set(COMPACT_EVENT_TYPES)

export function isCompactEvent(event: { type: string }): event is CompactEvent {
  return COMPACT_EVENT_TYPE_SET.has(event.type)
}
