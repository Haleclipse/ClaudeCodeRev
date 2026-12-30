import { getInitialSettings } from '../utils/settings/settings.js'

/**
 * Turn completion verbs, honouring the `spinnerVerbs` setting: `replace` mode
 * swaps in the configured words, otherwise they follow the built-in ones.
 */
export function getTurnCompletionVerbs(): string[] {
  const config = getInitialSettings().spinnerVerbs
  if (!config) {
    return TURN_COMPLETION_VERBS
  }
  if (config.mode === 'replace') {
    return config.verbs.length > 0 ? config.verbs : TURN_COMPLETION_VERBS
  }
  return [...TURN_COMPLETION_VERBS, ...config.verbs]
}

// Past tense verbs for turn completion messages
// These verbs work naturally with "for [duration]" (e.g., "Worked for 5s")
export const TURN_COMPLETION_VERBS = [
  'Baked',
  'Brewed',
  'Churned',
  'Cogitated',
  'Cooked',
  'Crunched',
  'Sautéed',
  'Worked',
]
