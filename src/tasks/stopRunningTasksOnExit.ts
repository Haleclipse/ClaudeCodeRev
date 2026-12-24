import type { AppState } from '../state/AppStateStore.js'
import type { TaskStateBase } from '../Task.js'
import { logError } from '../utils/log.js'
import { emitTaskTerminatedSdk } from '../utils/sdkEventQueue.js'
import { evictTaskOutput } from '../utils/task/diskOutput.js'
import { isLocalShellTask } from './LocalShellTask/guards.js'

/**
 * Stop every running task as the process exits: kill shell commands, abort the
 * others that have an abort controller, and emit each one's terminal SDK event.
 * The task records in the store are left as they are.
 */
export function stopRunningTasksOnExit(tasks: AppState['tasks']): void {
  // Every task has the base fields; some can also be aborted
  for (const task of Object.values(tasks) as (TaskStateBase & {
    abortController?: AbortController
  })[]) {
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
