// Pure (non-React) kill helpers for LocalShellTask.
// Extracted so runAgent.ts can kill agent-scoped bash tasks without pulling
// React/Ink into its module graph (same rationale as guards.ts).

import type { AgentId } from '../../types/ids.js'
import { logForDebugging } from '../../utils/debug.js'
import { logError } from '../../utils/log.js'
import { dequeueAllMatching } from '../../utils/messageQueueManager.js'
import { emitTaskTerminatedSdk } from '../../utils/sdkEventQueue.js'
import { evictTaskOutput } from '../../utils/task/diskOutput.js'
import type { TaskRegistry } from '../../utils/task/framework.js'
import { isLocalShellTask } from './guards.js'

export function killTask(taskId: string, taskRegistry: TaskRegistry): void {
  let killed: { toolUseId?: string; description: string } | undefined
  // Set when the termination event was already sent with the notification
  let wasNotified = false
  taskRegistry.update(taskId, task => {
    if (task.status !== 'running' || !isLocalShellTask(task)) {
      return task
    }

    try {
      logForDebugging(`LocalShellTask ${taskId} kill requested`)
      task.shellCommand?.kill()
      task.shellCommand?.cleanup()
    } catch (error) {
      logError(error)
    }

    if (task.cleanupTimeoutId) {
      clearTimeout(task.cleanupTimeoutId)
    }

    wasNotified = task.notified
    killed = { toolUseId: task.toolUseId, description: task.description }
    return {
      ...task,
      status: 'killed',
      notified: true,
      shellCommand: null,
      cleanupTimeoutId: undefined,
      endTime: Date.now(),
    }
  })
  if (killed && !wasNotified) {
    emitTaskTerminatedSdk(taskId, 'stopped', {
      toolUseId: killed.toolUseId,
      summary: killed.description,
    })
  }
  void evictTaskOutput(taskId)
}

/**
 * Kill all running bash tasks spawned by a given agent.
 * Called from runAgent.ts finally block so background processes don't outlive
 * the agent that started them (prevents 10-day fake-logs.sh zombies). That step
 * is skipped (keepaliveGated) when a background agent completes with keepalive
 * reasons: its background shells are then left to finish, and a command a
 * subagent starts in the background is killed after
 * CLAUDE_SUBAGENT_BG_SHELL_MAX_MS.
 */
export function killShellTasksForAgent(
  agentId: AgentId,
  taskRegistry: TaskRegistry,
): void {
  for (const [taskId, task] of Object.entries(taskRegistry.all())) {
    if (
      isLocalShellTask(task) &&
      task.agentId === agentId &&
      task.status === 'running'
    ) {
      logForDebugging(
        `killShellTasksForAgent: killing orphaned shell task ${taskId} (agent ${agentId} exiting)`,
      )
      killTask(taskId, taskRegistry)
    }
  }
  // Purge any queued notifications addressed to this agent — its query loop
  // has exited and won't drain them. killTask fires 'killed' notifications
  // asynchronously; drop the ones already queued and any that land later sit
  // harmlessly (no consumer matches a dead agentId).
  dequeueAllMatching(cmd => cmd.agentId === agentId)
}
