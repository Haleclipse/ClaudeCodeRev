import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'

/** Repeats of the same action within this window are not reported again */
const DEDUPE_WINDOW_MS = 1000

const lastFiredAt = new Map<string, number>()

/**
 * Analytics event for a keybinding that ran. Command bindings are reported
 * under one id so that the command name is not sent.
 */
export function logKeybindingFired(action: string): void {
  const actionId = action.startsWith('command:') ? 'command:custom' : action
  const now = Date.now()
  const last = lastFiredAt.get(actionId)
  if (last !== undefined && now - last < DEDUPE_WINDOW_MS) return
  lastFiredAt.set(actionId, now)
  logEvent('tengu_keybinding_fired', {
    action_id:
      actionId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}
