import {
  isLocalAgentTask,
  isParkedAgentTask,
  type LocalAgentTaskState,
} from '../tasks/LocalAgentTask/LocalAgentTask.js'
import type { AppState } from '../state/AppStateStore.js'
import type { AgentId } from '../types/ids.js'
import type { QueuedCommand } from '../types/textInputTypes.js'

export type ParkedAgentNotifications = {
  agentId: AgentId
  prompt: string
  consumedCommands: QueuedCommand[]
}

/**
 * The queued task notifications addressed to parked local agents, one entry per
 * agent with the notification texts joined into a single prompt.
 */
export function groupParkedAgentNotifications(
  commands: readonly QueuedCommand[],
  tasks: AppState['tasks'] | undefined,
): ParkedAgentNotifications[] {
  if (!tasks || commands.length === 0) return []
  const parkedTasks = new Map<AgentId, LocalAgentTaskState>()
  const commandsByAgent = new Map<AgentId, QueuedCommand[]>()
  for (const command of commands) {
    if (!command.agentId || command.mode !== 'task-notification') continue
    let task = parkedTasks.get(command.agentId)
    if (!task) {
      const candidate = tasks[command.agentId]
      if (!isLocalAgentTask(candidate) || !isParkedAgentTask(candidate)) {
        continue
      }
      task = candidate
      parkedTasks.set(command.agentId, task)
    }
    const queued = commandsByAgent.get(command.agentId) ?? []
    queued.push(command)
    commandsByAgent.set(command.agentId, queued)
  }
  return Array.from(commandsByAgent, ([agentId, consumedCommands]) => ({
    agentId,
    prompt: consumedCommands
      .map(c => (typeof c.value === 'string' ? c.value : ''))
      .filter(Boolean)
      .join('\n\n'),
    consumedCommands,
  }))
}
