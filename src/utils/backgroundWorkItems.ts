import { getSessionCronTasks } from '../bootstrap/state.js'
import { cronToHuman } from './cron.js'
import { truncate } from './truncate.js'

/** One line in the exit-time "Background work is running" dialog. */
export type BackgroundWorkItem = {
  label: string
  detail?: string
}

const PROMPT_PREVIEW_LENGTH = 50

/**
 * Background work that stops when this session exits: the session's cron
 * tasks, as "scheduled task · <schedule> · <prompt>".
 */
export function collectBackgroundWorkItems(): BackgroundWorkItem[] {
  const items: BackgroundWorkItem[] = []
  for (const task of getSessionCronTasks()) {
    items.push({
      label: 'scheduled task',
      detail: `${cronToHuman(task.cron)} · ${truncate(task.prompt, PROMPT_PREVIEW_LENGTH, true)}`,
    })
  }
  return items
}
