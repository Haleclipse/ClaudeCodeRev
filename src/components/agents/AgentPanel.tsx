import type { TaskState } from '../../tasks/types.js'

/**
 * Whether a task counts as an agent panel entry: local agents (other than
 * the main session), in-process teammates, workflows and remote agents.
 */
export function isPanelTask(task: TaskState): boolean {
  switch (task.type) {
    case 'local_agent':
      return task.agentType !== 'main-session'
    case 'in_process_teammate':
    case 'local_workflow':
    case 'remote_agent':
      return true
    default:
      return false
  }
}
