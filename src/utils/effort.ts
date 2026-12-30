// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import {
  getInitialSettings,
  updateSettingsForSource,
} from './settings/settings.js'
import { isProSubscriber } from './auth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { get3PModelCapabilityOverride } from './model/modelSupportOverrides.js'
import { getCanonicalName } from './model/model.js'
import {
  getAPIProviderForModel,
  isFirstPartyFeatureProvider,
} from './model/providers.js'
import { isEnvTruthy } from './envUtils.js'
import { getGlobalConfig, saveGlobalConfig } from './config.js'
import { resolveEffortOption } from '../cli/startupOptions.js'
import { getTotalOutputTokens } from '../bootstrap/state.js'
import { isWritableRemoteSession } from '../remote/remoteSessionHandle.js'
import type { EffortLevel } from 'src/entrypoints/sdk/runtimeTypes.js'

export type { EffortLevel }

export const EFFORT_LEVELS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly EffortLevel[]

export type EffortValue = EffortLevel | number

// @[MODEL LAUNCH]: Add the new model to the allowlist if it supports the effort parameter.
export function modelSupportsEffort(model: string): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT)) {
    return true
  }
  const supported3P = get3PModelCapabilityOverride(model, 'effort')
  if (supported3P !== undefined) {
    return supported3P
  }
  const m = getCanonicalName(model)
  // Exclude known legacy models (haiku, older opus/sonnet variants)
  if (
    m.includes('claude-3-') ||
    m === 'claude-opus-4-0' ||
    m === 'claude-opus-4-1' ||
    m === 'claude-sonnet-4-0' ||
    m === 'claude-sonnet-4-5' ||
    m === 'claude-haiku-4-5'
  ) {
    return false
  }
  // Supported by a subset of Claude 4 models
  if (
    m === 'claude-opus-4-7' ||
    m === 'claude-opus-4-6' ||
    m === 'claude-sonnet-4-6'
  ) {
    return true
  }

  // IMPORTANT: Do not change the default effort support without notifying
  // the model launch DRI and research. This is a sensitive setting that can
  // greatly affect model quality and bashing.

  // Default to true for unknown model strings on 1P.
  // Do not default to true for 3P as they have different formats for their
  // model strings (ex. anthropics/claude-code#30795)
  return isFirstPartyFeatureProvider(getAPIProviderForModel(model))
}

// @[MODEL LAUNCH]: Add the new model to the lists below to set its 'max' effort support.
// Haiku and the listed older models don't support 'max'; unknown / future ids
// only do on 1P.
export function modelSupportsMaxEffort(model: string): boolean {
  const supported3P = get3PModelCapabilityOverride(model, 'max_effort')
  if (supported3P !== undefined) {
    return supported3P
  }
  if (process.env.USER_TYPE === 'ant' && resolveAntModel(model)) {
    return true
  }
  const m = getCanonicalName(model)
  if (
    m.includes('claude-3-') ||
    m === 'claude-opus-4-0' ||
    m === 'claude-opus-4-1' ||
    m === 'claude-opus-4-5' ||
    m === 'claude-sonnet-4-0' ||
    m === 'claude-sonnet-4-5' ||
    m === 'claude-haiku-4-5'
  ) {
    return false
  }
  if (
    m === 'claude-opus-4-7' ||
    m === 'claude-opus-4-6' ||
    m === 'claude-sonnet-4-6'
  ) {
    return true
  }
  return isFirstPartyFeatureProvider(getAPIProviderForModel(model))
}

export function modelSupportsXhighEffort(model: string): boolean {
  const supported3P = get3PModelCapabilityOverride(model, 'xhigh_effort')
  if (supported3P !== undefined) {
    return supported3P
  }
  const m = getCanonicalName(model)
  if (
    m.includes('claude-3-') ||
    m === 'claude-opus-4-0' ||
    m === 'claude-opus-4-1' ||
    m === 'claude-opus-4-5' ||
    m === 'claude-opus-4-6' ||
    m === 'claude-sonnet-4-0' ||
    m === 'claude-sonnet-4-5' ||
    m === 'claude-sonnet-4-6' ||
    m === 'claude-haiku-4-5'
  ) {
    return false
  }
  if (m === 'claude-opus-4-7') {
    return true
  }
  return isFirstPartyFeatureProvider(getAPIProviderForModel(model))
}

export function isEffortLevel(value: string): value is EffortLevel {
  return (EFFORT_LEVELS as readonly string[]).includes(value)
}

export function parseEffortValue(value: unknown): EffortValue | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined
  }
  if (typeof value === 'number' && isValidNumericEffort(value)) {
    return value
  }
  const str = String(value).toLowerCase()
  if (isEffortLevel(str)) {
    return str
  }
  const numericValue = parseInt(str, 10)
  if (!isNaN(numericValue) && isValidNumericEffort(numericValue)) {
    return numericValue
  }
  return undefined
}

/**
 * Numeric values are model-default only and not persisted.
 * 'max' is session-scoped for external users (ants can persist it).
 * Write sites call this before saving to settings so the Zod schema
 * (which only accepts string levels) never rejects a write.
 */
export function toPersistableEffort(
  value: EffortValue | undefined,
): EffortLevel | undefined {
  if (
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh'
  ) {
    return value
  }
  if (value === 'max' && process.env.USER_TYPE === 'ant') {
    return value
  }
  return undefined
}

/**
 * Decide what effort level (if any) to persist when the user selects a model
 * in ModelPicker. Keeps an explicit prior /effort choice sticky even when it
 * matches the picked model's default, while letting purely-default and
 * session-ephemeral effort (CLI --effort) fall through
 * to undefined so it follows future model-default changes.
 *
 * priorPersisted must come from userSettings on disk
 * (getSettingsForSource('userSettings')?.effortLevel), NOT merged settings
 * (project/policy layers would leak into the user's global settings.json)
 * and NOT AppState.effortValue (includes session-scoped sources that
 * deliberately do not write to settings.json).
 */
export function resolvePickerEffortPersistence(
  picked: EffortLevel | undefined,
  modelDefault: EffortLevel,
  priorPersisted: EffortLevel | undefined,
  toggledInPicker: boolean,
): EffortLevel | undefined {
  const hadExplicit = priorPersisted !== undefined || toggledInPicker
  return hadExplicit || picked !== modelDefault ? picked : undefined
}

export function getEffortEnvOverride(): EffortValue | null | undefined {
  const envOverride = process.env.CLAUDE_CODE_EFFORT_LEVEL
  return envOverride?.toLowerCase() === 'unset' ||
    envOverride?.toLowerCase() === 'auto'
    ? null
    : parseEffortValue(envOverride)
}

/** Opus 4.7 keeps its launch default until the user picks an effort level. */
export function isOpus47LaunchPinned(model: string): boolean {
  return (
    getCanonicalName(model).includes('opus-4-7') &&
    !getGlobalConfig().unpinOpus47LaunchEffort
  )
}

/**
 * Resolve the effort value that will actually be sent to the API for a given
 * model, following the full precedence chain:
 *   env CLAUDE_CODE_EFFORT_LEVEL → Opus 4.7 launch default (until
 *   unpinOpus47LaunchEffort is set) → appState.effortValue → model default
 *
 * Returns undefined when no effort parameter should be sent (the model doesn't
 * support effort, or env set to 'unset' and the Opus 4.7 launch default is not
 * in effect).
 */
export function resolveAppliedEffort(
  model: string,
  appStateEffortValue: EffortValue | undefined,
): EffortValue | undefined {
  if (!modelSupportsEffort(model)) return undefined
  const isOpus47LaunchDefault = isOpus47LaunchPinned(model)
  const defaultEffort = getDefaultEffortForModel(model)
  const envOverride = getEffortEnvOverride()
  if (envOverride === null) {
    return isOpus47LaunchDefault ? defaultEffort : undefined
  }
  const resolved =
    envOverride ??
    (isOpus47LaunchDefault ? defaultEffort : undefined) ??
    appStateEffortValue ??
    defaultEffort
  // API rejects 'max' on non-Opus-4.6 models — downgrade to 'high'.
  if (resolved === 'max' && !modelSupportsMaxEffort(model)) {
    return 'high'
  }
  if (resolved === 'xhigh' && !modelSupportsXhighEffort(model)) {
    return 'high'
  }
  return resolved
}

/**
 * Whether changing the effort level should first be confirmed: the prompt cache
 * of the conversation is lost. That takes output since the last confirmation,
 * a model with effort support, and a change in what gets sent (for a pinned
 * Opus 4.7, a level other than auto or its default).
 */
export function shouldConfirmEffortChange(
  next: EffortValue | undefined,
  current: EffortValue | undefined,
  model: string,
  ackedOutputTokens: number,
): boolean {
  const outputTokens = getTotalOutputTokens()
  if (outputTokens === 0 || outputTokens === ackedOutputTokens) return false
  if (!modelSupportsEffort(model)) return false
  if (isOpus47LaunchPinned(model)) {
    if (next === undefined || next === getDefaultEffortForModel(model)) {
      return false
    }
  } else if (
    resolveAppliedEffort(model, next) === resolveAppliedEffort(model, current)
  ) {
    return false
  }
  if (
    isWritableRemoteSession() &&
    next !== undefined &&
    toPersistableEffort(next) === undefined
  ) {
    return false
  }
  return true
}

/**
 * Save a chosen level to userSettings (undefined clears it; a level that is not
 * persisted leaves the settings alone) and end the Opus 4.7 launch default.
 * Returns the error when the settings cannot be written.
 */
export function persistEffortLevel(
  value: EffortValue | undefined,
): Error | undefined {
  const persistable =
    value !== undefined ? toPersistableEffort(value) : undefined
  if (value === undefined || persistable !== undefined) {
    const result = updateSettingsForSource('userSettings', {
      effortLevel: persistable,
    })
    if (result.error) return result.error
  }
  saveGlobalConfig(current =>
    current.unpinOpus47LaunchEffort
      ? current
      : { ...current, unpinOpus47LaunchEffort: true },
  )
  return undefined
}

/**
 * Parse an --effort flag value. An explicitly given value also sets
 * unpinOpus47LaunchEffort; otherwise falls back to the effort setting.
 */
export function resolveEffortFlag(flag: unknown): EffortValue | undefined {
  if (parseEffortValue(flag) !== undefined) {
    saveGlobalConfig(current =>
      current.unpinOpus47LaunchEffort
        ? current
        : { ...current, unpinOpus47LaunchEffort: true },
    )
  }
  return resolveEffortOption({
    cli: { effort: flag },
    env: process.env,
    settings: getInitialSettings(),
  })
}

/**
 * Resolve the effort level to show the user. Wraps resolveAppliedEffort
 * with the 'high' fallback (what the API uses when no effort param is sent).
 * Single source of truth for the status bar and /effort output (CC-1088).
 */
export function getDisplayedEffortLevel(
  model: string,
  appStateEffort: EffortValue | undefined,
): EffortLevel {
  const resolved = resolveAppliedEffort(model, appStateEffort) ?? 'high'
  return convertEffortValueToLevel(resolved)
}

/**
 * The displayed effort level for analytics: undefined when the model has no
 * effort support.
 */
export function getSupportedEffortLevel(
  model: string,
  appStateEffort: EffortValue | undefined,
): EffortLevel | undefined {
  return modelSupportsEffort(model)
    ? getDisplayedEffortLevel(model, appStateEffort)
    : undefined
}

/**
 * Build the ` with {level} effort` suffix shown in Logo/Spinner.
 * Returns empty string if the user hasn't explicitly set an effort value.
 * Delegates to resolveAppliedEffort() so the displayed level matches what
 * the API actually receives (including max→high clamp for non-Opus models).
 */
export function getEffortSuffix(
  model: string,
  effortValue: EffortValue | undefined,
): string {
  if (effortValue === undefined) return ''
  const resolved = resolveAppliedEffort(model, effortValue)
  if (resolved === undefined) return ''
  return ` with ${convertEffortValueToLevel(resolved)} effort`
}

export function isValidNumericEffort(value: number): boolean {
  return Number.isInteger(value)
}

export function convertEffortValueToLevel(value: EffortValue): EffortLevel {
  if (typeof value === 'string') {
    // Runtime guard: value may come from remote config (GrowthBook) where
    // TypeScript types can't help us. Coerce unknown strings to 'high'
    // rather than passing them through unchecked.
    return isEffortLevel(value) ? value : 'high'
  }
  if (process.env.USER_TYPE === 'ant' && typeof value === 'number') {
    if (value <= 50) return 'low'
    if (value <= 85) return 'medium'
    if (value <= 100) return 'high'
    return 'max'
  }
  return 'high'
}

/**
 * Get user-facing description for effort levels
 *
 * @param level The effort level to describe
 * @returns Human-readable description
 */
export function getEffortLevelDescription(level: EffortLevel): string {
  switch (level) {
    case 'low':
      return 'Quick, straightforward implementation with minimal overhead'
    case 'medium':
      return 'Balanced approach with standard implementation and testing'
    case 'high':
      return 'Comprehensive implementation with extensive testing and documentation'
    case 'xhigh':
      return `Deeper reasoning than high, just below maximum (${XHIGH_EFFORT_MODELS})`
    case 'max':
      return 'Maximum capability with deepest reasoning'
  }
}

/** The models user-facing text names for the xhigh and max levels. */
export const XHIGH_EFFORT_MODELS = 'Opus 4.7 only'
export const MAX_EFFORT_MODELS = 'Opus 4.6/4.7, Sonnet 4.6'

/**
 * Get user-facing description for effort values (both string and numeric)
 *
 * @param value The effort value to describe
 * @returns Human-readable description
 */
export function getEffortValueDescription(value: EffortValue): string {
  if (process.env.USER_TYPE === 'ant' && typeof value === 'number') {
    return `[ANT-ONLY] Numeric effort value of ${value}`
  }

  if (typeof value === 'string') {
    const description = getEffortLevelDescription(value)
    // Pro nudge toward medium (tengu_slate_finch)
    if (
      value === 'high' &&
      isProSubscriber() &&
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_slate_finch', false)
    ) {
      return `${description} · burns fastest — medium handles most tasks`
    }
    return description
  }
  return 'Balanced approach with standard implementation and testing'
}

// @[MODEL LAUNCH]: Update the default effort levels for new models
export function getDefaultEffortForModel(
  model: string,
): EffortValue | undefined {
  if (process.env.USER_TYPE === 'ant') {
    const config = getAntModelOverrideConfig()
    const isDefaultModel =
      config?.defaultModel !== undefined &&
      model.toLowerCase() === config.defaultModel.toLowerCase()
    if (isDefaultModel && config?.defaultModelEffortLevel) {
      return config.defaultModelEffortLevel
    }
    const antModel = resolveAntModel(model)
    if (antModel) {
      if (antModel.defaultEffortLevel) {
        return antModel.defaultEffortLevel
      }
      if (antModel.defaultEffortValue !== undefined) {
        return antModel.defaultEffortValue
      }
    }
    // Always default ants to undefined/high
    return undefined
  }

  // IMPORTANT: Do not change the default effort level without notifying
  // the model launch DRI and research. Default effort is a sensitive setting
  // that can greatly affect model quality and bashing.

  const canonical = getCanonicalName(model)

  // Default effort on Opus 4.7 to xhigh.
  if (canonical === 'claude-opus-4-7') {
    return 'xhigh'
  }

  return 'high'
}
