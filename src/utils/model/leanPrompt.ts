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
export function isRemainingLeanPromptModel(_model: string): boolean {
  return false
}

// Model IDs ending in "-eap" (optionally followed by "[1m]" and the like)
function isEapModelId(model: string): boolean {
  return /-eap($|\[)/i.test(model)
}

// Lean-prompt models named by the client data (the canonical name contains a
// simple_system_prompt key whose value is true) or by the tengu_velvet_cascade
// config (the canonical name contains one of its `models` entries)
function isClientDataLeanPromptModel(model: string): boolean {
  const canonical = getCanonicalName(model)
  const models = getGlobalConfig().clientDataCache?.simple_system_prompt
  if (
    typeof models === 'object' &&
    models !== null &&
    Object.entries(models).some(
      ([name, enabled]) => enabled === true && canonical.includes(name),
    )
  ) {
    return true
  }
  const config = getFeatureValue_CACHED_MAY_BE_STALE<unknown>(
    'tengu_velvet_cascade',
    null,
  )
  if (
    typeof config !== 'object' ||
    config === null ||
    !('models' in config) ||
    !Array.isArray(config.models)
  ) {
    return false
  }
  return config.models.some(
    name => typeof name === 'string' && canonical.includes(name),
  )
}

function isLeanPromptModel(model: string): boolean {
  return (
    getCanonicalName(model) === 'claude-opus-4-7' ||
    isAdditionalLeanPromptModel(model) ||
    isFurtherLeanPromptModel(model) ||
    isRemainingLeanPromptModel(model) ||
    isEapModelId(model) ||
    isClientDataLeanPromptModel(model)
  )
}

/**
 * Whether this model gets the lean tool descriptions, system prompt and memory
 * prompt: any model with CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT set, or a lean-prompt
 * model with an "-eap" ID or named by the client data or tengu_velvet_cascade,
 * or with the
 * tengu_vellum_lantern flag on; a falsy value
 * (0 / false / no / off) of the variable turns it off regardless. Memoized per
 * model.
 */
export const isLeanPromptEnabled = memoize((model?: string): boolean => {
  if (!model) return false
  if (isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT)) return true
  if (isEnvDefinedFalsy(process.env.CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT)) {
    return false
  }
  if (!isLeanPromptModel(model)) return false
  if (
    isRemainingLeanPromptModel(model) ||
    isEapModelId(model) ||
    isClientDataLeanPromptModel(model)
  ) {
    return true
  }
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_vellum_lantern', false)
})
