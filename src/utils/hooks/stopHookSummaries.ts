/**
 * The background work and scheduled tasks of the session, as Stop and
 * SubagentStop hooks receive them.
 */
import {
  getSessionCronTasks,
  type SessionCronTask,
} from '../../bootstrap/state.js'
import type {
  BackgroundTaskSummary,
  SessionCronSummary,
} from '../../entrypoints/agentSdkTypes.js'
import { isBackgroundTask, type TaskState } from '../../tasks/types.js'
import { TASK_TYPE_LABELS } from '../backgroundWorkItems.js'
import { truncateWithCharCount } from '../stringUtils.js'

// Longest task description, command and cron prompt a summary carries
const MAX_SUMMARY_TEXT_LENGTH = 1000

// The fields read here; some members of the task union are stubs without them
type SummarizedTask = TaskState & {
  id: string
  type: string
  description: string
  command: string
  agentType: string
  server?: string
  tool?: string
  serverName: string
  toolName: string
  workflowName?: string
}

/** The running or pending tasks that are not in the foreground. */
export function summarizeBackgroundTasks(
  tasks: Record<string, TaskState>,
): BackgroundTaskSummary[] {
  const summaries: BackgroundTaskSummary[] = []
  for (const task of Object.values(tasks) as SummarizedTask[]) {
    if (!isBackgroundTask(task)) continue
    const summary: BackgroundTaskSummary = {
      id: task.id,
      type: TASK_TYPE_LABELS[task.type] ?? task.type,
      status: task.status,
      description: truncateWithCharCount(
        task.description,
        MAX_SUMMARY_TEXT_LENGTH,
      ),
    }
    switch (task.type) {
      case 'local_bash':
        summary.command = truncateWithCharCount(
          task.command,
          MAX_SUMMARY_TEXT_LENGTH,
        )
        break
      case 'local_agent':
        summary.agent_type = task.agentType
        break
      case 'monitor_mcp':
        summary.server = task.server
        summary.tool = task.tool
        break
      case 'mcp_task':
        summary.server = task.serverName
        summary.tool = task.toolName
        break
      case 'local_workflow':
        summary.name = task.workflowName
        break
      case 'in_process_teammate':
      case 'remote_agent':
      case 'dream':
        break
    }
    summaries.push(summary)
  }
  return summaries
}

export function summarizeSessionCrons(
  tasks: SessionCronTask[] = getSessionCronTasks(),
): SessionCronSummary[] {
  return tasks.map(task => ({
    id: task.id,
    schedule: task.cron,
    recurring: task.recurring ?? false,
    prompt: truncateWithCharCount(task.prompt, MAX_SUMMARY_TEXT_LENGTH),
  }))
}
