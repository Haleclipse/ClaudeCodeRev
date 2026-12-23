// Shared logic for stopping a running task.
// Used by TaskStopTool (LLM-invoked) and SDK stop_task control request.

import type { SetAppState } from '../Task.js'
import { getTaskByType } from '../tasks.js'
import { notifyOwnerAgentTaskStopped } from '../tools/MonitorTool/monitorEvents.js'
import type { AgentId } from '../types/ids.js'
import {
  canAgentAccessTask,
  getAgentDisplayName,
} from '../utils/agentOwnership.js'
import { emitTaskTerminatedSdk } from '../utils/sdkEventQueue.js'
import type { TaskRegistry } from '../utils/task/framework.js'
import { isLocalShellTask } from './LocalShellTask/guards.js'

export class StopTaskError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'not_found'
      | 'not_running'
      | 'unsupported_type'
      | 'not_owner',
  ) {
    super(message)
    this.name = 'StopTaskError'
  }
}

type StopTaskContext = {
  taskRegistry: TaskRegistry
  setAppState: SetAppState
  /** Agent asking for the stop; omitted for the main session. */
  callerAgentId?: AgentId
}

type StopTaskResult = {
  taskId: string
  taskType: string
  command: string | undefined
}

/**
 * Look up a task by ID, validate it is running, kill it, and mark it as notified.
 *
 * Throws {@link StopTaskError} when the task cannot be stopped (not found,
 * not running, owned by another agent, or unsupported type). Callers can
 * inspect `error.code` to distinguish the failure reason.
 */
export async function stopTask(
  taskId: string,
  context: StopTaskContext,
): Promise<StopTaskResult> {
  const { taskRegistry, setAppState, callerAgentId } = context
  const task = taskRegistry.get(taskId)

  if (!task) {
    throw new StopTaskError(`No task found with ID: ${taskId}`, 'not_found')
  }

  if (task.status !== 'running') {
    throw new StopTaskError(
      `Task ${taskId} is not running (status: ${task.status})`,
      'not_running',
    )
  }

  if (!canAgentAccessTask(callerAgentId, task.agentId)) {
    throw new StopTaskError(
      `Task ${taskId} is owned by ${getAgentDisplayName(task.agentId)}; agent ${callerAgentId} cannot stop it.`,
      'not_owner',
    )
  }

  const taskImpl = getTaskByType(task.type)
  if (!taskImpl) {
    throw new StopTaskError(
      `Unsupported task type: ${task.type}`,
      'unsupported_type',
    )
  }

  await taskImpl.kill(taskId, taskRegistry, setAppState)

  // Bash: suppress the "exit code 137" notification (noise). Agent tasks: don't
  // suppress — the AbortError catch sends a notification carrying
  // extractPartialResult(agentMessages), which is the payload not noise.
  if (isLocalShellTask(task)) {
    let suppressed = false
    taskRegistry.update(taskId, prevTask => {
      if (prevTask.notified) {
        return prevTask
      }
      suppressed = true
      return { ...prevTask, notified: true }
    })
    // Suppressing the XML notification also suppresses print.ts's parsed
    // task_notification SDK event — emit it directly so SDK consumers see
    // the task close.
    if (suppressed) {
      emitTaskTerminatedSdk(taskId, 'stopped', {
        toolUseId: task.toolUseId,
        summary: task.description,
      })
    }
  }

  // Tell the owning agent when someone else stopped one of its shell tasks.
  if (
    isLocalShellTask(task) &&
    task.agentId !== undefined &&
    callerAgentId !== task.agentId
  ) {
    notifyOwnerAgentTaskStopped({
      taskId,
      toolUseId: task.toolUseId,
      description: task.description,
      ownerAgentId: task.agentId,
    })
  }

  const command = isLocalShellTask(task) ? task.command : task.description

  return { taskId, taskType: task.type, command }
}
