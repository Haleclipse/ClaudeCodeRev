import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { getGlobalConfig } from './config.js'
import { getCanonicalName } from './model/model.js'

// Sent with regular prompts (the thinking_reminder attachment) while
// isThinkingReminderEnabled() holds
export const THINKING_REMINDER =
  'Respond with just the action or changes and without a thinking block, unless this is a redesign or requires fresh reasoning.'

/**
 * Thinking-frequency reminders: for claude-opus-4-7 only. A "true" or "false"
 * tengu_loud_sugary_rock2 value in the client data cache decides; otherwise the
 * feature value of the same name. Adds the thinking_guidance section and the
 * thinking_reminder attachment.
 */
export function isThinkingReminderEnabled(model: string): boolean {
  if (getCanonicalName(model) !== 'claude-opus-4-7') return false
  const clientValue =
    getGlobalConfig().clientDataCache?.tengu_loud_sugary_rock2
  if (clientValue === 'true') return true
  if (clientValue === 'false') return false
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_loud_sugary_rock2', false)
}
