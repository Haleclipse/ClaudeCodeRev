import { getIsNonInteractiveSession } from '../bootstrap/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { isEnvTruthy } from './envUtils.js'

/**
 * Whether local agent tasks are listed in the task panel under the prompt
 * footer (rather than folded into the background-task pill). Off in
 * non-interactive sessions.
 */
export function isAgentPanelEnabled(): boolean {
  if (getIsNonInteractiveSession()) return false
  if (isEnvTruthy(process.env.CLAUDE_CODE_FORK_SUBAGENT)) return true
  if (isEnvTruthy(undefined)) return true
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_copper_fox', false)
}
