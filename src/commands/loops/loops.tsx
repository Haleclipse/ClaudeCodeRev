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
  addSessionHook,
  getSessionHooks,
  removeSessionHook,
} from '../../utils/hooks/sessionHooks.js'
import type { PromptHook } from '../../utils/settings/types.js'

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
  const setAppState = context.setAppStateForTasks ?? context.setAppState
  const sessionId = getSessionId()
  const cronTasks = await listAllCronTasks()
  const stopMatchers =
    getSessionHooks(context.getAppState(), sessionId, 'Stop').get('Stop') ?? []
  // Prompt-type Stop hooks with an empty matcher in the current session.
  const stopHooks: PromptHook[] = []
  for (const matcher of stopMatchers) {
    if (matcher.matcher !== '') continue
    for (const hook of matcher.hooks) {
      if (hook.type === 'prompt') stopHooks.push(hook)
    }
  }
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
    const hook = stopHooks.find(h => h.prompt === loop.condition)
    if (hook) {
      removeSessionHook(setAppState, sessionId, 'Stop', hook)
      onDone('Stop hook cleared', { display: 'system' })
    } else {
      onDone('Stop hook not found', { display: 'system' })
    }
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
    // A new stop-hook loop replaces the existing prompt-type Stop hooks.
    for (const hook of stopHooks) {
      removeSessionHook(setAppState, sessionId, 'Stop', hook)
    }
    addSessionHook(setAppState, sessionId, 'Stop', '', {
      type: 'prompt',
      prompt: loop.condition,
    })
    logEvent('tengu_stop_hook_added', { promptLength: loop.condition.length })
    onDone('Stop hook set', { display: 'system' })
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
