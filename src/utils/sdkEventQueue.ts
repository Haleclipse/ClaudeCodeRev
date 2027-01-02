import type { UUID } from 'crypto'
import { randomUUID } from 'crypto'
import { getIsNonInteractiveSession, getSessionId } from '../bootstrap/state.js'
import type { TaskStatus } from '../Task.js'
import type { SdkWorkflowProgress } from '../types/tools.js'

type TaskStartedEvent = {
  type: 'system'
  subtype: 'task_started'
  task_id: string
  tool_use_id?: string
  description: string
  subagent_type?: string
  task_type?: string
  workflow_name?: string
  prompt?: string
  skip_transcript?: boolean
}

// Wire-safe subset of TaskState fields that changed. Excludes
// abortController, messages, result. Clients merge it into their local task
// map.
export type TaskUpdatedPatch = {
  status?: TaskStatus
  description?: string
  end_time?: number
  total_paused_ms?: number
  error?: string
  is_backgrounded?: boolean
}

// Emitted by updateTaskState() when an update changes any patch field.
type TaskUpdatedEvent = {
  type: 'system'
  subtype: 'task_updated'
  task_id: string
  patch: TaskUpdatedPatch
}

type TaskProgressEvent = {
  type: 'system'
  subtype: 'task_progress'
  task_id: string
  tool_use_id?: string
  description: string
  subagent_type?: string
  usage: {
    total_tokens: number
    tool_uses: number
    duration_ms: number
  }
  last_tool_name?: string
  summary?: string
  // Delta batch of workflow state changes. Clients upsert by
  // `${type}:${index}` then group by phaseIndex to rebuild the phase tree,
  // same fold as collectFromEvents + groupByPhase in PhaseProgress.tsx.
  workflow_progress?: SdkWorkflowProgress[]
}

// Emitted when a foreground agent completes without being backgrounded.
// Drained by drainSdkEvents() directly into the output stream — does NOT
// go through the print.ts XML task_notification parser and does NOT trigger
// the LLM loop. Consumers (e.g. VS Code session.ts) use this to remove the
// task from the subagent panel.
type TaskNotificationSdkEvent = {
  type: 'system'
  subtype: 'task_notification'
  task_id: string
  tool_use_id?: string
  status: 'completed' | 'failed' | 'stopped'
  output_file: string
  summary: string
  usage?: {
    total_tokens: number
    tool_uses: number
    duration_ms: number
  }
  skip_transcript?: boolean
}

// Mirrors notifySessionStateChanged. The CCR bridge already receives this
// via its own listener; SDK consumers (scmuxd, VS Code) need the same signal
// to know when the main turn's generator is idle vs actively producing.
// The 'idle' transition fires AFTER heldBackResult flushes and the bg-agent
// do-while loop exits — so SDK consumers can trust it as the authoritative
// "turn is over" signal even when result was withheld for background agents.
type SessionStateChangedEvent = {
  type: 'system'
  subtype: 'session_state_changed'
  state: 'idle' | 'running' | 'requires_action'
}

// Loop-side text notification. Mirrors the interactive REPL notification
// queue (key/priority/timeout). JSX notifications are not emitted on this
// channel.
type NotificationSdkEvent = {
  type: 'system'
  subtype: 'notification'
  key: string
  text: string
  priority: 'low' | 'medium' | 'high' | 'immediate'
  color?: string
  timeout_ms?: number
}

// Summary of a finished turn, from the job classifier
type PostTurnSummaryEvent = {
  type: 'system'
  subtype: 'post_turn_summary'
  // The assistant message being summarized
  summarizes_uuid: string
  status_category: 'blocked' | 'review_ready'
  status_detail: string
  needs_action: string
}

// Mid-turn progress line, mirroring the task_summary session metadata
type TaskSummaryEvent = {
  type: 'system'
  subtype: 'task_summary'
  detail: string | null
}

export type SdkEvent =
  | TaskStartedEvent
  | TaskUpdatedEvent
  | TaskProgressEvent
  | TaskNotificationSdkEvent
  | SessionStateChangedEvent
  | NotificationSdkEvent
  | PostTurnSummaryEvent
  | TaskSummaryEvent

const MAX_QUEUE_SIZE = 1000
const CLI_OWNER_KEY = 'cli'

// The key of the queue the functions below work on
const getOwnerKey = (): string => CLI_OWNER_KEY

const queues = new Map<string, SdkEvent[]>()

function getQueue(): SdkEvent[] {
  const ownerKey = getOwnerKey()
  let queue = queues.get(ownerKey)
  if (!queue) {
    queue = []
    queues.set(ownerKey, queue)
  }
  return queue
}

function getExistingQueue(): SdkEvent[] | null {
  return queues.get(getOwnerKey()) ?? null
}

export function enqueueSdkEvent(event: SdkEvent): void {
  // SDK events are only consumed (drained) in headless/streaming mode.
  // In TUI mode they would accumulate up to the cap and never be read.
  if (!getIsNonInteractiveSession()) {
    return
  }
  const queue = getQueue()
  if (queue.length >= MAX_QUEUE_SIZE) {
    queue.shift()
  }
  queue.push(event)
}

export function drainSdkEvents(): Array<
  SdkEvent & { uuid: UUID; session_id: string }
> {
  const queue = getExistingQueue()
  if (!queue || queue.length === 0) {
    return []
  }
  const events = queue.splice(0)
  return events.map(e => ({
    ...e,
    uuid: randomUUID(),
    session_id: getSessionId(),
  }))
}

/**
 * Emit a task_notification SDK event for a task reaching a terminal state.
 *
 * registerTask() always emits task_started; this is the closing bookend.
 * Call this from any exit path that sets a task terminal WITHOUT going
 * through enqueuePendingNotification-with-<task-id> (print.ts parses that
 * XML into the same SDK event, so paths that do both would double-emit).
 * Notifications addressed to a subagent are the exception: print.ts only
 * drains main-thread ones, so enqueueShellNotification calls this for them too.
 * Paths that suppress the XML notification (notified:true pre-set, kill
 * paths, abort branches) must call this directly so SDK consumers
 * (Scuttle's bg-task dot, VS Code subagent panel) see the task close.
 */
export function emitTaskTerminatedSdk(
  taskId: string,
  status: 'completed' | 'failed' | 'stopped',
  opts?: {
    toolUseId?: string
    summary?: string
    outputFile?: string
    usage?: { total_tokens: number; tool_uses: number; duration_ms: number }
    skipTranscript?: boolean
  },
): void {
  enqueueSdkEvent({
    type: 'system',
    subtype: 'task_notification',
    task_id: taskId,
    tool_use_id: opts?.toolUseId,
    status,
    output_file: opts?.outputFile ?? '',
    summary: opts?.summary ?? '',
    usage: opts?.usage,
    skip_transcript: opts?.skipTranscript,
  })
}
