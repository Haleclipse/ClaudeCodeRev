// LocalShellTask state type, type guard, and the stop-on-exit walk over all
// running tasks. Extracted from LocalShellTask.tsx so non-React consumers
// (stopTask.ts via print.ts) don't pull React/ink into the module graph.

import type { AppState } from '../../state/AppStateStore.js'
import type { TaskStateBase } from '../../Task.js'
import type { AgentId } from '../../types/ids.js'
import { logError } from '../../utils/log.js'
import { emitTaskTerminatedSdk } from '../../utils/sdkEventQueue.js'
import type { ShellCommand } from '../../utils/ShellCommand.js'
import { evictTaskOutput } from '../../utils/task/diskOutput.js'

export type BashTaskKind = 'bash' | 'monitor'

export type LocalShellTaskState = TaskStateBase & {
  type: 'local_bash' // Keep as 'local_bash' for backward compatibility with persisted session state
  command: string
  // getCwd() when the task was registered.
  cwd?: string
  result?: {
    code: number
    interrupted: boolean
  }
  completionStatusSentInAttachment: boolean
  shellCommand: ShellCommand | null
  cleanupTimeoutId?: NodeJS.Timeout
  // Track what we last reported for computing deltas (total lines from TaskOutput)
  lastReportedTotalLines: number
  // Whether the task has been backgrounded (false = foreground running, true = backgrounded)
  isBackgrounded: boolean
  // Agent that spawned this task. Used to kill orphaned bash tasks when the
  // agent exits (see killShellTasksForAgent). Undefined = main thread.
  agentId?: AgentId
  // UI display variant. 'monitor' → shows description instead of command,
  // 'Monitor details' dialog title, distinct status bar pill.
  kind?: BashTaskKind
}

export function isLocalShellTask(task: unknown): task is LocalShellTaskState {
  return (
    typeof task === 'object' &&
    task !== null &&
    'type' in task &&
    task.type === 'local_bash'
  )
}

/**
 * Stop every running task as the process exits: kill shell commands, abort the
 * others that have an abort controller, and emit each one's terminal SDK event.
 * The task records in the store are left as they are.
 */
export function stopRunningTasksOnExit(tasks: AppState['tasks']): void {
  for (const task of Object.values(tasks)) {
    if (task.status !== 'running') continue
    try {
      if (isLocalShellTask(task)) {
        task.shellCommand?.kill()
        task.shellCommand?.cleanup()
      } else if ('abortController' in task) {
        task.abortController?.abort()
      }
      emitTaskTerminatedSdk(task.id, 'stopped', {
        toolUseId: task.toolUseId,
        summary: task.description,
      })
      void evictTaskOutput(task.id)
    } catch (error) {
      logError(error)
    }
  }
}
