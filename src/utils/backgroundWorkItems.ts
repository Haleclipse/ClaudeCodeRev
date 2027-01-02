import {
  getSessionCronTasks,
  type SessionCronTask,
} from '../bootstrap/state.js'
import { getInflightWork } from '../jobs/inflightWork.js'
import type { AppState } from '../state/AppStateStore.js'
import { getPillLabel } from '../tasks/pillLabel.js'
import { type BackgroundTaskState, isBackgroundTask } from '../tasks/types.js'
import { uniq } from './array.js'
import { computeNextCronRun, cronToHuman, parseCronExpression } from './cron.js'
import { formatDuration } from './format.js'
import { plural } from './stringUtils.js'
import { truncate } from './truncate.js'

/** One line in the exit-time "Background work is running" dialog. */
export type BackgroundWorkItem = {
  label: string
  detail?: string
}

const PROMPT_PREVIEW_LENGTH = 50

export const TASK_TYPE_LABELS: Record<string, string> = {
  local_agent: 'subagent',
  local_workflow: 'workflow',
  local_bash: 'shell',
  monitor_mcp: 'monitor',
  mcp_task: 'MCP task',
  in_process_teammate: 'teammate',
  dream: 'dream',
  remote_agent: 'cloud session',
}

/**
 * Background work that stops when this session exits: the session's cron
 * tasks, as "scheduled task · <schedule> · <prompt>".
 */
export function collectBackgroundWorkItems(): BackgroundWorkItem[] {
  const items: BackgroundWorkItem[] = []
  for (const task of getSessionCronTasks()) {
    items.push({
      label: 'scheduled task',
      detail: `${describeScheduledTask(task)} · ${truncate(task.prompt, PROMPT_PREVIEW_LENGTH, true)}`,
    })
  }
  return items
}

// Recurring tasks read as their cron schedule, one-shot tasks as the time left
// until the first run after creation.
function describeScheduledTask(task: SessionCronTask): string {
  if (task.recurring) return cronToHuman(task.cron)
  const fields = parseCronExpression(task.cron)
  const nextRun =
    fields && computeNextCronRun(fields, new Date(task.createdAt))
  if (!nextRun) return cronToHuman(task.cron)
  const remainingMs = Math.max(0, nextRun.getTime() - Date.now())
  return `Runs once in ${formatDuration(remainingMs, { mostSignificantOnly: true })}`
}

/**
 * Background tasks (other than remote agents, and dreams unless asked for)
 * followed by the scheduled tasks, for the exit dialog.
 */
export function listBackgroundWorkItems(
  tasks: AppState['tasks'],
  { includeDream = false }: { includeDream?: boolean } = {},
): BackgroundWorkItem[] {
  const items: BackgroundWorkItem[] = []
  for (const task of Object.values(tasks)) {
    if (!isBackgroundTask(task) || task.type === 'remote_agent') continue
    if (!includeDream && task.type === 'dream') continue
    items.push({
      label: TASK_TYPE_LABELS[task.type],
      detail: truncate(task.description, PROMPT_PREVIEW_LENGTH, true),
    })
  }
  items.push(...collectBackgroundWorkItems())
  return items
}

// Background tasks other than remote agents.
function getLocalBackgroundTasks(
  tasks: AppState['tasks'],
): BackgroundTaskState[] {
  return Object.values(tasks).filter(
    (task): task is BackgroundTaskState =>
      isBackgroundTask(task) && task.type !== 'remote_agent',
  )
}

/**
 * The background tasks (other than remote agents) and scheduled tasks of the
 * session: how many and their types.
 */
export function countInflightWork(tasks: AppState['tasks']): {
  count: number
  kinds: string[]
} {
  const backgroundTasks = getLocalBackgroundTasks(tasks)
  const scheduledCount = getSessionCronTasks().length
  const kinds: string[] = uniq(backgroundTasks.map(task => task.type))
  if (scheduledCount > 0) kinds.push('session_cron')
  return { count: backgroundTasks.length + scheduledCount, kinds }
}

/**
 * The background tasks (other than remote agents) and scheduled tasks of the
 * session: how many, their types, and a one-line summary.
 */
export function summarizeBackgroundWork(tasks: AppState['tasks']): {
  count: number
  kinds: string[]
  summary: string
} {
  const backgroundTasks = getLocalBackgroundTasks(tasks)
  const scheduledTasks = collectBackgroundWorkItems()
  const count = backgroundTasks.length + scheduledTasks.length
  const kinds: string[] = uniq(backgroundTasks.map(task => task.type))
  if (scheduledTasks.length > 0) kinds.push('session_cron')
  const parts = [
    getPillLabel(backgroundTasks),
    scheduledTasks.length
      ? `${scheduledTasks.length} ${plural(scheduledTasks.length, 'loop')}`
      : '',
  ]
  return { count, kinds, summary: parts.filter(Boolean).join(', ') }
}

/** Printed on detach while background tasks are running. */
export function getDetachedTasksHint(): string | undefined {
  const { tasks } = getInflightWork()
  if (tasks === 0) return
  return `Detached — ${tasks} ${plural(tasks, 'task')} still running. Run \`claude agents\` to see your background sessions.`
}
