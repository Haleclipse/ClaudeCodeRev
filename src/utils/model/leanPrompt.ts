import { memoize } from 'lodash-es'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { getGlobalConfig } from '../config.js'
import { isEnvDefinedFalsy, isEnvTruthy } from '../envUtils.js'
import { getCanonicalName } from './model.js'

// Second model check of isLeanPromptModel; matches no model
export function isAdditionalLeanPromptModel(_model: string): boolean {
  return false
}

// Third model check of isLeanPromptModel; matches no model
export function isFurtherLeanPromptModel(_model: string): boolean {
  return false
}

// Fourth model check of isLeanPromptModel; matches no model
function isRemainingLeanPromptModel(_model: string): boolean {
  return false
}

// Lean-prompt models named by the client data: the canonical name contains a
// simple_system_prompt key whose value is true
function isClientDataLeanPromptModel(model: string): boolean {
  const models = getGlobalConfig().clientDataCache?.simple_system_prompt
  if (typeof models !== 'object' || models === null) return false
  const canonical = getCanonicalName(model)
  return Object.entries(models).some(
    ([name, enabled]) => enabled === true && canonical.includes(name),
  )
}

function isLeanPromptModel(model: string): boolean {
  return (
    getCanonicalName(model) === 'claude-opus-4-7' ||
    isAdditionalLeanPromptModel(model) ||
    isFurtherLeanPromptModel(model) ||
    isRemainingLeanPromptModel(model) ||
    isClientDataLeanPromptModel(model)
  )
}

/**
 * Whether this model gets the lean tool descriptions, system prompt and memory
 * prompt: a lean-prompt model with CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT set, named
 * by the client data, or with the tengu_vellum_lantern flag on; a falsy value
 * (0 / false / no / off) of the variable turns it off regardless. Memoized per
 * model.
 */
export const isLeanPromptEnabled = memoize((model?: string): boolean => {
  if (!model || !isLeanPromptModel(model)) return false
  if (isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT)) return true
  if (isEnvDefinedFalsy(process.env.CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT)) {
    return false
  }
  if (isRemainingLeanPromptModel(model) || isClientDataLeanPromptModel(model)) {
    return true
  }
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_vellum_lantern', false)
})
