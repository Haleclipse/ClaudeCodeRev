/**
 * Events that carry the UI and SDK callbacks of automatic compaction through
 * the query() stream, so that its consumers apply them.
 */

import type { SpinnerMode } from '../../components/Spinner/types.js'
import type { SDKStatus } from '../../entrypoints/agentSdkTypes.js'
import type { CompactProgressEvent, ToolUseContext } from '../../Tool.js'

export type CompactEvent =
  | { type: 'compact_progress'; event: CompactProgressEvent }
  | {
      type: 'sdk_status'
      status: SDKStatus
      metadata?: Parameters<NonNullable<ToolUseContext['setSDKStatus']>>[1]
    }
  | { type: 'stream_mode'; mode: SpinnerMode }
  | { type: 'response_length'; op: 'reset' }
  | { type: 'response_length'; op: 'add'; delta: number }

/** Types of the compaction events */
export const COMPACT_EVENT_TYPES = [
  'compact_progress',
  'sdk_status',
  'stream_mode',
  'response_length',
]
const COMPACT_EVENT_TYPE_SET = new Set(COMPACT_EVENT_TYPES)

export function isCompactEvent(event: { type: string }): event is CompactEvent {
  return COMPACT_EVENT_TYPE_SET.has(event.type)
}
