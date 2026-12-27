import * as React from 'react'
import { getSessionId } from '../../bootstrap/state.js'
import {
  type LoopEntry,
  LoopsDialog,
  type NewLoop,
} from '../../components/LoopsDialog.js'
import { logEvent } from '../../services/analytics/index.js'
import type { LocalJSXCommandCall } from '../../types/command.js'
import { cronToHuman, parseCronExpression } from '../../utils/cron.js'
import {
  addCronTask,
  listAllCronTasks,
  removeCronTasks,
} from '../../utils/cronTasks.js'
import {
  clearGoal,
  getGoalHooks,
  setGoal,
} from '../../utils/sessionGoal.js'

const INTERVAL_RE = /^(\d+)([smhd])$/i

/**
 * Interval ("30s", "5m", "2h", "1d") → cron expression. Seconds round up to
 * whole minutes; minutes past 59 become whole hours. Returns null for zero,
 * out-of-range values, or a result parseCronExpression rejects.
 */
function intervalToCron(interval: string): string | null {
  const match = interval.match(INTERVAL_RE)
  if (!match) return null
  const n = parseInt(match[1]!, 10)
  if (n < 1) return null
  let cron: string
  switch (match[2]!.toLowerCase()) {
    case 's':
      cron = `*/${Math.max(1, Math.ceil(n / 60))} * * * *`
      break
    case 'm':
      cron = n <= 59 ? `*/${n} * * * *` : `0 */${Math.round(n / 60)} * * *`
      break
    case 'h':
      if (n > 23) return null
      cron = `0 */${n} * * *`
      break
    case 'd':
      if (n > 31) return null
      cron = `0 0 */${n} * *`
      break
    default:
      return null
  }
  return parseCronExpression(cron) ? cron : null
}

export const call: LocalJSXCommandCall = async (onDone, context) => {
  logEvent('tengu_loops_command', {})
  const cronTasks = await listAllCronTasks()
  const stopHooks = getGoalHooks(context.getAppState(), getSessionId())
  const loops: LoopEntry[] = [
    ...cronTasks.map(task => ({
      kind: 'cron' as const,
      id: task.id,
      cron: task.cron,
      human: cronToHuman(task.cron),
      prompt: task.prompt,
    })),
    ...stopHooks.map((hook, i) => ({
      kind: 'stophook' as const,
      id: `stophook-${i}`,
      condition: hook.prompt,
    })),
  ]

  async function handleDelete(loop: LoopEntry): Promise<void> {
    if (loop.kind === 'cron') {
      try {
        await removeCronTasks([loop.id])
        onDone(`Loop ${loop.id} deleted`, { display: 'system' })
      } catch (e) {
        onDone(`Failed to delete loop ${loop.id}: ${e}`, { display: 'system' })
      }
      return
    }
    const cleared = clearGoal(context)
    onDone(cleared === null ? 'Stop hook not found' : 'Stop hook cleared', {
      display: 'system',
    })
  }

  async function handleCreate(loop: NewLoop): Promise<void> {
    if (loop.kind === 'cron') {
      const cron = intervalToCron(loop.interval)
      if (!cron) {
        onDone(`Invalid interval: ${loop.interval}`, { display: 'system' })
        return
      }
      const id = await addCronTask(cron, loop.prompt, true, false)
      onDone(`Loop ${id} created (${cronToHuman(cron)})`, {
        display: 'system',
      })
      return
    }
    // A new stop-hook loop becomes the session goal, replacing any goal
    const error = setGoal(loop.condition, context)
    onDone(error ?? 'Stop hook set', { display: 'system' })
  }

  return (
    <LoopsDialog
      loops={loops}
      onDelete={loop => void handleDelete(loop)}
      onCreate={loop => void handleCreate(loop)}
      onCancel={() => onDone('', { display: 'skip' })}
    />
  )
}
