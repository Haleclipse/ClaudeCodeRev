import memoize from 'lodash-es/memoize.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { isEnvTruthy } from './envUtils.js'
import { getCanonicalName } from './model/model.js'

// Second model check of isLeanPromptModel; matches no model
function isAdditionalLeanPromptModel(_model: string): boolean {
  return false
}

function isLeanPromptModel(model: string): boolean {
  return (
    getCanonicalName(model) === 'claude-opus-4-7' ||
    isAdditionalLeanPromptModel(model)
  )
}

/**
 * Whether this model gets the lean tool descriptions, system prompt and memory
 * prompt: a lean-prompt model with CLAUDE_CODE_LEAN_PROMPT set or the
 * tengu_vellum_lantern flag on. Memoized per model.
 */
export const isLeanPromptEnabled = memoize((model?: string): boolean => {
  if (!model || !isLeanPromptModel(model)) return false
  if (isEnvTruthy(process.env.CLAUDE_CODE_LEAN_PROMPT)) return true
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_vellum_lantern', false)
})
