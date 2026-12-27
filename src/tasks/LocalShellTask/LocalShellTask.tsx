import { feature } from 'bun:bundle'
import { stat } from 'fs/promises'
import {
  OUTPUT_FILE_TAG,
  STATUS_TAG,
  SUMMARY_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
  TOOL_USE_ID_TAG,
} from '../../constants/xml.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import type { AppState } from '../../state/AppStateStore.js'
import type {
  LocalShellSpawnInput,
  Task,
  TaskContext,
  TaskHandle,
} from '../../Task.js'
import { createTaskStateBase, type TaskStateBase } from '../../Task.js'
import type { AgentId } from '../../types/ids.js'
import { getCwd } from '../../utils/cwd.js'
import { tailFile } from '../../utils/fsOperations.js'
import { logError } from '../../utils/log.js'
import { enqueuePendingNotification } from '../../utils/messageQueueManager.js'
import { emitTaskTerminatedSdk } from '../../utils/sdkEventQueue.js'
import type { ExecResult, ShellCommand } from '../../utils/ShellCommand.js'
import {
  evictTaskOutput,
  getTaskOutputPath,
} from '../../utils/task/diskOutput.js'
import type { TaskRegistry } from '../../utils/task/framework.js'
import { escapeXml } from '../../utils/xml.js'
import {
  addAgentKeepalive,
  backgroundAgentTask,
  isLocalAgentTask,
  removeAgentKeepalive,
} from '../LocalAgentTask/LocalAgentTask.js'
import { isMainSessionTask } from '../LocalMainSessionTask.js'
import {
  type BashTaskKind,
  isLocalShellTask,
  type LocalShellTaskState,
} from './guards.js'
import { killTask } from './killShellTasks.js'

/** Prefix that identifies a LocalShellTask summary to the UI collapse transform. */
export const BACKGROUND_BASH_SUMMARY_PREFIX = 'Background command '

const STALL_CHECK_INTERVAL_MS = 5_000
const STALL_THRESHOLD_MS = 45_000
const STALL_TAIL_BYTES = 1024
// Default lifetime of a subagent's background command
// (CLAUDE_SUBAGENT_BG_SHELL_MAX_MS overrides it)
const SUBAGENT_BG_SHELL_MAX_MS = 3_600_000

// Last-line patterns that suggest a command is blocked waiting for keyboard
// input. Used to gate the stall notification — we stay silent on commands that
// are merely slow (git log -S, long builds) and only notify when the tail
// looks like an interactive prompt the model can act on. See CC-1175.
const PROMPT_PATTERNS = [
  /\(y\/n\)/i, // (Y/n), (y/N)
  /\[y\/n\]/i, // [Y/n], [y/N]
  /\(yes\/no\)/i,
  /\b(?:Do you|Would you|Shall I|Are you sure|Ready to)\b.*\? *$/i, // directed questions
  /Press (any key|Enter)/i,
  /Continue\?/i,
  /Overwrite\?/i,
]

export function looksLikePrompt(tail: string): boolean {
  const lastLine = tail.trimEnd().split('\n').pop() ?? ''
  return PROMPT_PATTERNS.some(p => p.test(lastLine))
}

// Output-side analog of peekForStdinData (utils/process.ts): fire a one-shot
// notification if output stops growing and the tail looks like a prompt.
function startStallWatchdog(
  taskId: string,
  description: string,
  kind: BashTaskKind | undefined,
  toolUseId?: string,
  agentId?: AgentId,
): () => void {
  if (kind === 'monitor') return () => {}
  const outputPath = getTaskOutputPath(taskId)
  let lastSize = 0
  let lastGrowth = Date.now()
  let cancelled = false

  const timer = setInterval(() => {
    void stat(outputPath).then(
      s => {
        if (s.size > lastSize) {
          lastSize = s.size
          lastGrowth = Date.now()
          return
        }
        if (Date.now() - lastGrowth < STALL_THRESHOLD_MS) return
        void tailFile(outputPath, STALL_TAIL_BYTES).then(
          ({ content }) => {
            if (cancelled) return
            if (!looksLikePrompt(content)) {
              // Not a prompt — keep watching. Reset so the next check is
              // 45s out instead of re-reading the tail on every tick.
              lastGrowth = Date.now()
              return
            }
            // Latch before the async-boundary-visible side effects so an
            // overlapping tick's callback sees cancelled=true and bails.
            cancelled = true
            clearInterval(timer)
            const toolUseIdLine = toolUseId
              ? `\n<${TOOL_USE_ID_TAG}>${toolUseId}</${TOOL_USE_ID_TAG}>`
              : ''
            const summary = `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" appears to be waiting for interactive input`
            // No <status> tag — print.ts treats <status> as a terminal
            // signal and an unknown value falls through to 'completed',
            // falsely closing the task for SDK consumers. Statusless
            // notifications are skipped by the SDK emitter (progress ping).
            const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${OUTPUT_FILE_TAG}>${outputPath}</${OUTPUT_FILE_TAG}>
<${SUMMARY_TAG}>${escapeXml(summary)}</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>
Last output:
${content.trimEnd()}

The command is likely blocked on an interactive prompt. Kill this task and re-run with piped input (e.g., \`echo y | command\`) or a non-interactive flag if one exists.`
            enqueuePendingNotification({
              value: message,
              mode: 'task-notification',
              priority: 'next',
              agentId,
            })
            logFeatureOk('task_local_shell_stall_detected')
          },
          () => {},
        )
      },
      () => {}, // File may not exist yet
    )
  }, STALL_CHECK_INTERVAL_MS)
  timer.unref()

  return () => {
    cancelled = true
    clearInterval(timer)
  }
}

function enqueueShellNotification(
  taskId: string,
  description: string,
  status: 'completed' | 'failed' | 'killed',
  exitCode: number | undefined,
  taskRegistry: TaskRegistry,
  abortSpeculation: (() => void) | undefined,
  toolUseId?: string,
  kind: BashTaskKind = 'bash',
  agentId?: AgentId,
): void {
  // Atomically check and set notified flag to prevent duplicate notifications.
  // If the task was already marked as notified (e.g., by TaskStopTool), skip
  // enqueueing to avoid sending redundant messages to the model.
  let shouldEnqueue = false
  taskRegistry.update(taskId, task => {
    if (task.notified) {
      return task
    }
    shouldEnqueue = true
    return { ...task, notified: true }
  })

  if (!shouldEnqueue) {
    return
  }

  if (status === 'completed') logFeatureOk('task_local_shell')
  else if (status === 'failed')
    logFeatureBad('task_local_shell', 'task_local_shell_failed')

  // Abort any active speculation — background task state changed, so speculated
  // results may reference stale task output. The prompt suggestion text is
  // preserved; only the pre-computed response is discarded.
  abortSpeculation?.()

  let summary: string
  if (feature('MONITOR_TOOL') && kind === 'monitor') {
    // Monitor is streaming-only (post-#22764) — the script exiting means
    // the stream ended, not "condition met". Distinct from the bash prefix
    // so Monitor completions don't fold into the "N background commands
    // completed" collapse.
    switch (status) {
      case 'completed':
        summary = `Monitor "${description}" stream ended`
        break
      case 'failed':
        summary = `Monitor "${description}" script failed${exitCode !== undefined ? ` (exit ${exitCode})` : ''}`
        break
      case 'killed':
        summary = `Monitor "${description}" stopped`
        break
    }
  } else {
    switch (status) {
      case 'completed':
        summary = `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" completed${exitCode !== undefined ? ` (exit code ${exitCode})` : ''}`
        break
      case 'failed':
        summary = `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" failed${exitCode !== undefined ? ` with exit code ${exitCode}` : ''}`
        break
      case 'killed':
        summary = `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" was stopped`
        break
    }
  }

  const outputPath = getTaskOutputPath(taskId)
  const toolUseIdLine = toolUseId
    ? `\n<${TOOL_USE_ID_TAG}>${toolUseId}</${TOOL_USE_ID_TAG}>`
    : ''
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${OUTPUT_FILE_TAG}>${outputPath}</${OUTPUT_FILE_TAG}>
<${STATUS_TAG}>${status}</${STATUS_TAG}>
<${SUMMARY_TAG}>${escapeXml(summary)}</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>`

  enqueuePendingNotification({
    value: message,
    mode: 'task-notification',
    priority: feature('MONITOR_TOOL') ? 'next' : 'later',
    agentId,
  })
}

export const LocalShellTask: Task = {
  name: 'LocalShellTask',
  type: 'local_bash',
  async kill(taskId, taskRegistry) {
    killTask(taskId, taskRegistry)
  },
}

export async function spawnShellTask(
  input: LocalShellSpawnInput & { shellCommand: ShellCommand },
  context: TaskContext,
): Promise<TaskHandle> {
  const { command, description, shellCommand, toolUseId, agentId, kind } = input
  const { taskRegistry, abortSpeculation } = context

  // TaskOutput owns the data — use its taskId so disk writes are consistent
  const { taskOutput } = shellCommand
  const taskId = taskOutput.taskId

  const taskState: LocalShellTaskState = {
    ...createTaskStateBase(taskId, 'local_bash', description, toolUseId),
    type: 'local_bash',
    status: 'running',
    command,
    cwd: getCwd(),
    completionStatusSentInAttachment: false,
    shellCommand,
    lastReportedTotalLines: 0,
    isBackgrounded: true,
    agentId,
    kind,
  }

  taskRegistry.register(taskState)

  // A background command other than a monitor keeps its subagent alive until it
  // ends; a subagent's command is also killed after its maximum lifetime.
  let subagentTimeout: ReturnType<typeof setTimeout> | undefined
  if (kind !== 'monitor') {
    addAgentKeepalive(agentId, `bash:${taskId}`, taskRegistry)
    if (agentId !== undefined) {
      const maxMs =
        parseInt(process.env.CLAUDE_SUBAGENT_BG_SHELL_MAX_MS || '', 10) ||
        SUBAGENT_BG_SHELL_MAX_MS
      subagentTimeout = setTimeout(
        (
          taskId: string,
          description: string,
          taskRegistry: TaskRegistry,
          abortSpeculation: (() => void) | undefined,
          toolUseId: string | undefined,
          kind: BashTaskKind | undefined,
          agentId: AgentId,
        ) => {
          enqueueShellNotification(
            taskId,
            description,
            'killed',
            undefined,
            taskRegistry,
            abortSpeculation,
            toolUseId,
            kind,
            agentId,
          )
          killTask(taskId, taskRegistry)
        },
        maxMs,
        taskId,
        description,
        taskRegistry,
        abortSpeculation,
        toolUseId,
        kind,
        agentId,
      )
      subagentTimeout.unref?.()
    }
  }

  // Data flows through TaskOutput automatically — no stream listeners needed.
  // Just transition to backgrounded state so the process keeps running.
  shellCommand.background(taskId)

  const cancelStallWatchdog = startStallWatchdog(
    taskId,
    description,
    kind,
    toolUseId,
    agentId,
  )

  void shellCommand.result.then(async result => {
    cancelStallWatchdog()
    if (subagentTimeout) clearTimeout(subagentTimeout)
    await flushAndCleanup(shellCommand)
    let wasKilled = false

    taskRegistry.update<LocalShellTaskState>(taskId, task => {
      if (task.status === 'killed') {
        wasKilled = true
        return task
      }
      // Already notified (e.g. finalized by finalizeBackgroundedShellTask).
      if (task.notified) {
        return task
      }

      return {
        ...task,
        status: shellResultToTaskStatus(result),
        result: { code: result.code, interrupted: result.interrupted },
        shellCommand: null,
        endTime: Date.now(),
      }
    })

    enqueueShellNotification(
      taskId,
      description,
      wasKilled ? 'killed' : shellResultToTaskStatus(result),
      result.code,
      taskRegistry,
      abortSpeculation,
      toolUseId,
      kind,
      agentId,
    )
    if (kind !== 'monitor') {
      removeAgentKeepalive(agentId, `bash:${taskId}`, taskRegistry)
    }

    void evictTaskOutput(taskId)
  })

  return { taskId }
}

/**
 * Register a foreground task that could be backgrounded later.
 * Called when a bash command has been running long enough to show the BackgroundHint.
 * @returns taskId for the registered task
 */
export function registerForeground(
  input: LocalShellSpawnInput & { shellCommand: ShellCommand },
  taskRegistry: TaskRegistry,
  toolUseId?: string,
): string {
  const { command, description, shellCommand, agentId } = input

  const taskId = shellCommand.taskOutput.taskId

  const taskState: LocalShellTaskState = {
    ...createTaskStateBase(taskId, 'local_bash', description, toolUseId),
    type: 'local_bash',
    status: 'running',
    command,
    cwd: getCwd(),
    completionStatusSentInAttachment: false,
    shellCommand,
    lastReportedTotalLines: 0,
    isBackgrounded: false, // Not yet backgrounded - running in foreground
    agentId,
  }

  taskRegistry.register(taskState)
  return taskId
}

/**
 * Background a specific foreground task.
 * @returns true if backgrounded successfully, false otherwise
 */
function backgroundTask(
  taskId: string,
  taskRegistry: TaskRegistry,
  abortSpeculation: (() => void) | undefined,
): boolean {
  // Step 1: Get the task and shell command from current state
  const task = taskRegistry.get(taskId)
  if (!isLocalShellTask(task) || task.isBackgrounded || !task.shellCommand) {
    return false
  }

  const { shellCommand, description } = task
  const { toolUseId, kind, agentId } = task

  // Transition to backgrounded — TaskOutput continues receiving data automatically
  if (!shellCommand.background(taskId)) {
    return false
  }

  taskRegistry.update<LocalShellTaskState>(taskId, prevTask => {
    if (prevTask.isBackgrounded) {
      return prevTask
    }
    return { ...prevTask, isBackgrounded: true }
  })

  const cancelStallWatchdog = startStallWatchdog(
    taskId,
    description,
    kind,
    toolUseId,
    agentId,
  )

  // Set up result handler
  void shellCommand.result.then(async result => {
    cancelStallWatchdog()
    await flushAndCleanup(shellCommand)
    let wasKilled = false

    taskRegistry.update<LocalShellTaskState>(taskId, t => {
      if (t.status === 'killed') {
        wasKilled = true
        return t
      }
      // Already notified (e.g. finalized by finalizeBackgroundedShellTask).
      if (t.notified) {
        return t
      }

      return {
        ...t,
        status: shellResultToTaskStatus(result),
        result: { code: result.code, interrupted: result.interrupted },
        shellCommand: null,
        endTime: Date.now(),
      }
    })

    enqueueShellNotification(
      taskId,
      description,
      wasKilled ? 'killed' : shellResultToTaskStatus(result),
      result.code,
      taskRegistry,
      abortSpeculation,
      toolUseId,
      kind,
      agentId,
    )

    void evictTaskOutput(taskId)
  })

  return true
}

/**
 * Background ALL foreground tasks (bash commands and agents).
 * Called when user presses Ctrl+B to background all running tasks.
 */
/**
 * Check if there are any foreground tasks (bash or agent) that can be backgrounded.
 * Used to determine whether Ctrl+B should background existing tasks vs. background the session.
 */
export function hasForegroundTasks(state: AppState): boolean {
  return Object.values(state.tasks).some(task => {
    if (isLocalShellTask(task) && !task.isBackgrounded && task.shellCommand) {
      return true
    }
    // Exclude main session tasks - they display in the main view, not as foreground tasks
    if (
      isLocalAgentTask(task) &&
      !task.isBackgrounded &&
      !isMainSessionTask(task)
    ) {
      return true
    }
    return false
  })
}

export function backgroundAll(
  taskRegistry: TaskRegistry,
  abortSpeculation?: () => void,
): void {
  const tasks = taskRegistry.all()

  // Background all foreground bash tasks
  const foregroundBashTaskIds = Object.keys(tasks).filter(id => {
    const task = tasks[id]
    return isLocalShellTask(task) && !task.isBackgrounded && task.shellCommand
  })
  for (const taskId of foregroundBashTaskIds) {
    backgroundTask(taskId, taskRegistry, abortSpeculation)
  }

  // Background all foreground agent tasks
  const foregroundAgentTaskIds = Object.keys(tasks).filter(id => {
    const task = tasks[id]
    return isLocalAgentTask(task) && !task.isBackgrounded
  })
  for (const taskId of foregroundAgentTaskIds) {
    backgroundAgentTask(taskId, taskRegistry)
  }
  logFeatureOk('task_local_shell_background_all')
}

/**
 * Background the foreground task started by the tool_use block `toolUseId`: a
 * shell command, or a subagent other than the main session's.
 * @returns whether it was backgrounded
 */
export function backgroundTaskByToolUseId(
  toolUseId: string,
  taskRegistry: TaskRegistry,
  abortSpeculation?: () => void,
): boolean {
  for (const [taskId, task] of Object.entries(taskRegistry.all())) {
    if ((task as TaskStateBase).toolUseId !== toolUseId) continue
    if (isLocalShellTask(task) && !task.isBackgrounded && task.shellCommand) {
      return backgroundTask(taskId, taskRegistry, abortSpeculation)
    }
    if (
      isLocalAgentTask(task) &&
      !task.isBackgrounded &&
      !isMainSessionTask(task)
    ) {
      backgroundAgentTask(taskId, taskRegistry)
      return true
    }
    return false
  }
  return false
}

/**
 * Background an already-registered foreground task in-place.
 * Unlike spawn(), this does NOT re-register the task — it flips isBackgrounded
 * on the existing registration and sets up a completion handler.
 * Used when the auto-background timer fires after registerForeground() has
 * already registered the task (avoiding duplicate task_started SDK events).
 */
export function backgroundExistingForegroundTask(
  taskId: string,
  shellCommand: ShellCommand,
  description: string,
  taskRegistry: TaskRegistry,
  abortSpeculation: (() => void) | undefined,
  toolUseId?: string,
): boolean {
  if (!shellCommand.background(taskId)) {
    return false
  }

  let agentId: AgentId | undefined
  taskRegistry.update<LocalShellTaskState>(taskId, prevTask => {
    if (prevTask.isBackgrounded) {
      return prevTask
    }
    agentId = prevTask.agentId
    return { ...prevTask, isBackgrounded: true }
  })

  const cancelStallWatchdog = startStallWatchdog(
    taskId,
    description,
    undefined,
    toolUseId,
    agentId,
  )

  // Set up result handler (mirrors backgroundTask's handler)
  void shellCommand.result.then(async result => {
    cancelStallWatchdog()
    await flushAndCleanup(shellCommand)
    let wasKilled = false

    taskRegistry.update<LocalShellTaskState>(taskId, t => {
      if (t.status === 'killed') {
        wasKilled = true
        return t
      }
      // Already notified (e.g. finalized by finalizeBackgroundedShellTask).
      if (t.notified) {
        return t
      }
      return {
        ...t,
        status: shellResultToTaskStatus(result),
        result: { code: result.code, interrupted: result.interrupted },
        shellCommand: null,
        endTime: Date.now(),
      }
    })

    enqueueShellNotification(
      taskId,
      description,
      wasKilled ? 'killed' : shellResultToTaskStatus(result),
      result.code,
      taskRegistry,
      abortSpeculation,
      toolUseId,
      undefined,
      agentId,
    )

    void evictTaskOutput(taskId)
  })

  return true
}

/**
 * Finalize a backgrounded task whose command completed inside the foreground
 * loop (backgrounding raced with completion): mark it notified so the pending
 * <task_notification> is suppressed — the tool result already carries the full
 * output — and record the terminal status and result.
 * @returns true if this call finalized the task (it was not yet notified)
 */
export function finalizeBackgroundedShellTask(
  taskId: string,
  result: ExecResult,
  taskRegistry: TaskRegistry,
): boolean {
  let finalized = false
  taskRegistry.update<LocalShellTaskState>(taskId, t => {
    if (t.notified) return t
    finalized = true
    return {
      ...t,
      notified: true,
      status: shellResultToTaskStatus(result),
      result: { code: result.code, interrupted: result.interrupted },
      shellCommand: null,
      endTime: Date.now(),
    }
  })
  if (finalized) {
    const status = shellResultToTaskStatus(result)
    if (status === 'completed') logFeatureOk('task_local_shell')
    else if (status === 'failed')
      logFeatureBad('task_local_shell', 'task_local_shell_failed')
  }
  return finalized
}

/**
 * Unregister a foreground task when the command completes without being
 * backgrounded, and emit its terminal SDK event.
 */
export function unregisterForeground(
  taskId: string,
  status: 'completed' | 'failed' | 'stopped',
  taskRegistry: TaskRegistry,
): void {
  const task = taskRegistry.get(taskId)
  // Only remove if it's a foreground task (not backgrounded, not finalized)
  if (!isLocalShellTask(task) || task.isBackgrounded || task.notified) {
    return
  }
  taskRegistry.remove(taskId)
  emitTaskTerminatedSdk(taskId, status, {
    toolUseId: task.toolUseId,
    summary: task.description,
  })
}

/** SDK terminal status for a finished shell command. */
export function shellResultToSdkStatus(
  result: ExecResult,
): 'completed' | 'failed' | 'stopped' {
  if (result.interrupted) return 'stopped'
  return result.code === 0 ? 'completed' : 'failed'
}

/** Task status for a finished shell command. */
function shellResultToTaskStatus(
  result: ExecResult,
): 'completed' | 'failed' | 'killed' {
  if (result.interrupted) return 'killed'
  return result.code === 0 ? 'completed' : 'failed'
}

async function flushAndCleanup(shellCommand: ShellCommand): Promise<void> {
  try {
    await shellCommand.taskOutput.flush()
    shellCommand.cleanup()
  } catch (error) {
    logError(error)
  }
}
