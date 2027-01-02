import {
  OUTPUT_FILE_TAG,
  STATUS_TAG,
  SUMMARY_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
  TASK_TYPE_TAG,
  TOOL_USE_ID_TAG,
} from '../../constants/xml.js'
import { abortSpeculation } from '../../services/PromptSuggestion/speculation.js'
import type { AppState } from '../../state/AppStateStore.js'
import {
  isTerminalTaskStatus,
  type TaskStatus,
  type TaskType,
} from '../../Task.js'
import type { TaskState } from '../../tasks/types.js'
import type { AgentId } from '../../types/ids.js'
import { enqueuePendingNotification } from '../messageQueueManager.js'
import { enqueueSdkEvent, type TaskUpdatedPatch } from '../sdkEventQueue.js'
import { getTaskOutputDelta, getTaskOutputPath } from './diskOutput.js'

// Standard polling interval for all tasks
export const POLL_INTERVAL_MS = 1000

// Duration to display killed tasks before eviction
export const STOPPED_DISPLAY_MS = 3_000

// Grace period for terminal local_agent tasks in the coordinator panel
export const PANEL_GRACE_MS = 30_000

// Attachment type for task status updates
export type TaskAttachment = {
  type: 'task_status'
  taskId: string
  toolUseId?: string
  taskType: TaskType
  status: TaskStatus
  description: string
  deltaSummary: string | null // New output since last attachment
}

type SetAppState = (updater: (prev: AppState) => AppState) => void

export type TaskRegistry = {
  register(task: TaskState): void
  update<T extends TaskState>(taskId: string, updater: (task: T) => T): void
  remove(taskId: string): void
  evictTerminal(taskId: string): void
  applyOffsetsAndEvict(
    updatedTaskOffsets: Record<string, number>,
    evictedTaskIds: string[],
  ): void
  get(taskId: string): TaskState | undefined
  all(): Record<string, TaskState>
  /** Drop the pre-computed speculation, which a task change makes stale */
  abortSpeculation(): void
}

/** Drop the agent names that point at a removed task (copy on write). */
function removeAgentNamesFor(
  registry: Map<string, AgentId>,
  taskId: string,
): Map<string, AgentId> {
  if (registry === undefined || registry.size === 0) return registry
  let next: Map<string, AgentId> | undefined
  for (const [name, agentId] of registry) {
    if (agentId === taskId) (next ??= new Map(registry)).delete(name)
  }
  return next ?? registry
}

/**
 * TaskRegistry backed by AppState.tasks, for ToolUseContext.taskRegistry.
 */
export function createTaskRegistry(
  getAppState: () => AppState,
  setAppState: SetAppState,
): TaskRegistry {
  return {
    register(task) {
      registerTask(task, setAppState)
    },
    update(taskId, updater) {
      updateTaskState(taskId, setAppState, updater)
    },
    remove(taskId) {
      setAppState(prev => {
        if (!(taskId in prev.tasks)) return prev
        const { [taskId]: _removed, ...tasks } = prev.tasks
        return {
          ...prev,
          tasks,
          agentNameRegistry: removeAgentNamesFor(prev.agentNameRegistry, taskId),
        }
      })
    },
    evictTerminal(taskId) {
      evictTerminalTask(taskId, setAppState)
    },
    applyOffsetsAndEvict(updatedTaskOffsets, evictedTaskIds) {
      applyTaskOffsetsAndEvictions(
        setAppState,
        updatedTaskOffsets,
        evictedTaskIds,
      )
    },
    get(taskId) {
      return getAppState().tasks[taskId]
    },
    all() {
      return getAppState().tasks
    },
    abortSpeculation() {
      abortSpeculation(setAppState)
    },
  }
}

/**
 * Update a task's state in AppState.
 * Helper function for task implementations.
 * Generic to allow type-safe updates for specific task types.
 */
export function updateTaskState<T extends TaskState>(
  taskId: string,
  setAppState: SetAppState,
  updater: (task: T) => T,
): void {
  let patch: TaskUpdatedPatch | null = null
  setAppState(prev => {
    const task = prev.tasks?.[taskId] as T | undefined
    if (!task) {
      return prev
    }
    const updated = updater(task)
    if (updated === task) {
      // Updater returned the same reference (early-return no-op). Skip the
      // spread so s.tasks subscribers don't re-render on unchanged state.
      return prev
    }
    patch = computeTaskUpdatedPatch(task, updated)
    return {
      ...prev,
      tasks: {
        ...prev.tasks,
        [taskId]: updated,
      },
    }
  })
  if (patch !== null) {
    enqueueSdkEvent({
      type: 'system',
      subtype: 'task_updated',
      task_id: taskId,
      patch,
    })
  }
}

/**
 * Wire-safe fields that differ between two task states, or null when none
 * changed. error / is_backgrounded are included only when the new value is
 * defined.
 */
function computeTaskUpdatedPatch(
  prev: TaskState,
  next: TaskState,
): TaskUpdatedPatch | null {
  const patch: TaskUpdatedPatch = {}
  if (next.status !== prev.status) patch.status = next.status
  if (next.description !== prev.description)
    patch.description = next.description
  if (next.endTime !== prev.endTime) patch.end_time = next.endTime
  if (next.totalPausedMs !== prev.totalPausedMs)
    patch.total_paused_ms = next.totalPausedMs
  const prevError = 'error' in prev ? prev.error : undefined
  const nextError = 'error' in next ? next.error : undefined
  if (nextError !== prevError && nextError !== undefined) {
    patch.error = nextError
  }
  const prevBackgrounded =
    'isBackgrounded' in prev ? prev.isBackgrounded : undefined
  const nextBackgrounded =
    'isBackgrounded' in next ? next.isBackgrounded : undefined
  if (
    nextBackgrounded !== prevBackgrounded &&
    nextBackgrounded !== undefined
  ) {
    patch.is_backgrounded = nextBackgrounded
  }
  return Object.keys(patch).length > 0 ? patch : null
}

/**
 * Register a new task in AppState.
 */
export function registerTask(task: TaskState, setAppState: SetAppState): void {
  let isReplacement = false
  setAppState(prev => {
    const existing = prev.tasks[task.id]
    isReplacement = existing !== undefined
    // Carry forward UI-held state on re-register (resumeAgentBackground
    // replaces the task; user's retain shouldn't reset). startTime keeps
    // the panel sort stable; messages + diskLoaded preserve the viewed
    // transcript across the replace (the user's just-appended prompt lives
    // in messages and isn't on disk yet).
    const merged =
      existing && 'retain' in existing
        ? {
            ...task,
            retain: existing.retain,
            startTime: existing.startTime,
            messages: existing.messages,
            diskLoaded: existing.diskLoaded,
            pendingMessages: existing.pendingMessages,
            keepaliveReasons: existing.keepaliveReasons,
          }
        : task
    return { ...prev, tasks: { ...prev.tasks, [task.id]: merged } }
  })

  // Replacement (resume) — not a new start. Skip to avoid double-emit.
  if (isReplacement) return

  enqueueSdkEvent({
    type: 'system',
    subtype: 'task_started',
    task_id: task.id,
    tool_use_id: task.toolUseId,
    description: task.description,
    subagent_type:
      'agentType' in task
        ? (task.agentType as string | undefined)
        : undefined,
    task_type: task.type,
    workflow_name:
      'workflowName' in task
        ? (task.workflowName as string | undefined)
        : undefined,
    prompt: 'prompt' in task ? (task.prompt as string) : undefined,
    skip_transcript: task.skipTranscript,
  })
}

/**
 * Eagerly evict a terminal task from AppState.
 * The task must be in a terminal state (completed/failed/killed) with notified=true.
 * This allows memory to be freed without waiting for the next query loop iteration.
 * The lazy GC in generateTaskAttachments() remains as a safety net.
 */
export function evictTerminalTask(
  taskId: string,
  setAppState: SetAppState,
): void {
  setAppState(prev => {
    const task = prev.tasks?.[taskId]
    if (!task) return prev
    if (!isTerminalTaskStatus(task.status)) return prev
    if (!task.notified) return prev
    // Panel grace period — blocks eviction until deadline passes.
    // 'retain' in task narrows to LocalAgentTaskState (the only type with
    // that field); evictAfter is optional so 'evictAfter' in task would
    // miss tasks that haven't had it set yet.
    if ('retain' in task && (task.evictAfter ?? Infinity) > Date.now()) {
      return prev
    }
    if ('retain' in task && (task.keepaliveReasons?.size ?? 0) > 0) {
      return prev
    }
    const { [taskId]: _, ...remainingTasks } = prev.tasks
    return {
      ...prev,
      tasks: remainingTasks,
      agentNameRegistry: removeAgentNamesFor(prev.agentNameRegistry, taskId),
    }
  })
}

/**
 * Get all running tasks.
 */
export function getRunningTasks(state: AppState): TaskState[] {
  const tasks = state.tasks ?? {}
  return Object.values(tasks).filter(task => task.status === 'running')
}

/**
 * Generate attachments for tasks with new output or status changes.
 * Called by the framework to create push notifications.
 */
export async function generateTaskAttachments(
  tasks: Record<string, TaskState>,
): Promise<{
  attachments: TaskAttachment[]
  // Only the offset patch — NOT the full task. The task may transition to
  // completed during getTaskOutputDelta's async disk read, and spreading the
  // full stale snapshot would clobber that transition (zombifying the task).
  updatedTaskOffsets: Record<string, number>
  evictedTaskIds: string[]
}> {
  const attachments: TaskAttachment[] = []
  const updatedTaskOffsets: Record<string, number> = {}
  const evictedTaskIds: string[] = []

  for (const taskState of Object.values(tasks)) {
    if (taskState.notified) {
      switch (taskState.status) {
        case 'completed':
        case 'failed':
        case 'killed':
          // Evict terminal tasks — they've been consumed and can be GC'd
          evictedTaskIds.push(taskState.id)
          continue
        case 'pending':
          // Keep in map — hasn't run yet, but parent already knows about it
          continue
        case 'running':
          // Fall through to running logic below
          break
      }
    }

    if (taskState.status === 'running') {
      const delta = await getTaskOutputDelta(
        taskState.id,
        taskState.outputOffset,
      )
      if (delta.content) {
        updatedTaskOffsets[taskState.id] = delta.newOffset
      }
    }

    // Completed tasks are NOT notified here — each task type handles its own
    // completion notification via enqueuePendingNotification(). Generating
    // attachments here would race with those per-type callbacks, causing
    // dual delivery (one inline attachment + one separate API turn).
  }

  return { attachments, updatedTaskOffsets, evictedTaskIds }
}

/**
 * Apply the outputOffset patches and evictions from generateTaskAttachments.
 * Merges patches against FRESH prev.tasks (not the stale pre-await snapshot),
 * so concurrent status transitions aren't clobbered.
 */
export function applyTaskOffsetsAndEvictions(
  setAppState: SetAppState,
  updatedTaskOffsets: Record<string, number>,
  evictedTaskIds: string[],
): void {
  const offsetIds = Object.keys(updatedTaskOffsets)
  if (offsetIds.length === 0 && evictedTaskIds.length === 0) {
    return
  }
  setAppState(prev => {
    let changed = false
    const newTasks = { ...prev.tasks }
    for (const id of offsetIds) {
      const fresh = newTasks[id]
      // Re-check status on fresh state — task may have completed during the
      // await. If it's no longer running, the offset update is moot.
      if (fresh?.status === 'running') {
        newTasks[id] = { ...fresh, outputOffset: updatedTaskOffsets[id]! }
        changed = true
      }
    }
    for (const id of evictedTaskIds) {
      const fresh = newTasks[id]
      // Re-check terminal+notified on fresh state (TOCTOU: resume may have
      // replaced the task during the generateTaskAttachments await)
      if (!fresh || !isTerminalTaskStatus(fresh.status) || !fresh.notified) {
        continue
      }
      if ('retain' in fresh && (fresh.evictAfter ?? Infinity) > Date.now()) {
        continue
      }
      if ('retain' in fresh && (fresh.keepaliveReasons?.size ?? 0) > 0) {
        continue
      }
      delete newTasks[id]
      changed = true
    }
    if (!changed) return prev
    let agentNameRegistry = prev.agentNameRegistry
    for (const id of evictedTaskIds) {
      if (!(id in newTasks)) {
        agentNameRegistry = removeAgentNamesFor(agentNameRegistry, id)
      }
    }
    return { ...prev, tasks: newTasks, agentNameRegistry }
  })
}

/**
 * Poll all running tasks and check for updates.
 * This is the main polling loop called by the framework.
 */
export async function pollTasks(
  getAppState: () => AppState,
  setAppState: SetAppState,
): Promise<void> {
  const state = getAppState()
  const { attachments, updatedTaskOffsets, evictedTaskIds } =
    await generateTaskAttachments(state.tasks ?? {})

  applyTaskOffsetsAndEvictions(setAppState, updatedTaskOffsets, evictedTaskIds)

  // Send notifications for completed tasks
  for (const attachment of attachments) {
    enqueueTaskNotification(attachment)
  }
}

/**
 * Enqueue a task notification to the message queue.
 */
function enqueueTaskNotification(attachment: TaskAttachment): void {
  const statusText = getStatusText(attachment.status)

  const outputPath = getTaskOutputPath(attachment.taskId)
  const toolUseIdLine = attachment.toolUseId
    ? `\n<${TOOL_USE_ID_TAG}>${attachment.toolUseId}</${TOOL_USE_ID_TAG}>`
    : ''
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${attachment.taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${TASK_TYPE_TAG}>${attachment.taskType}</${TASK_TYPE_TAG}>
<${OUTPUT_FILE_TAG}>${outputPath}</${OUTPUT_FILE_TAG}>
<${STATUS_TAG}>${attachment.status}</${STATUS_TAG}>
<${SUMMARY_TAG}>Task "${attachment.description}" ${statusText}</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>`

  enqueuePendingNotification({ value: message, mode: 'task-notification' })
}

/**
 * Get human-readable status text.
 */
function getStatusText(status: TaskStatus): string {
  switch (status) {
    case 'completed':
      return 'completed successfully'
    case 'failed':
      return 'failed'
    case 'killed':
      return 'was stopped'
    case 'running':
      return 'is running'
    case 'pending':
      return 'is pending'
  }
}
