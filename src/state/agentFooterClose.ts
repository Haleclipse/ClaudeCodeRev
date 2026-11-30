import { killAsyncAgent } from '../tasks/LocalAgentTask/LocalAgentTask.js'
import type { TaskStatus } from '../Task.js'
import type { TaskRegistry } from '../utils/task/framework.js'
import type { AppState } from './AppStateStore.js'
import { stopOrDismissAgent } from './teammateViewHelpers.js'

/**
 * Footer close action on an agent row: a running task is killed, any other
 * task is dismissed. Returns which one happened.
 */
export function closeFooterAgentTask(
  taskId: string,
  status: TaskStatus,
  taskRegistry: TaskRegistry,
  setAppState: (updater: (prev: AppState) => AppState) => void,
): 'killed' | 'dismissed' {
  if (status === 'running') {
    killAsyncAgent(taskId, taskRegistry)
    return 'killed'
  }
  stopOrDismissAgent(taskId, setAppState)
  return 'dismissed'
}
