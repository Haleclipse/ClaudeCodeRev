import {
  getSessionCronTasks,
  type SessionCronTask,
} from '../bootstrap/state.js'
import { computeNextCronRun, cronToHuman, parseCronExpression } from './cron.js'
import { formatDuration } from './format.js'
import { truncate } from './truncate.js'

/** One line in the exit-time "Background work is running" dialog. */
export type BackgroundWorkItem = {
  label: string
  detail?: string
}

const PROMPT_PREVIEW_LENGTH = 50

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
