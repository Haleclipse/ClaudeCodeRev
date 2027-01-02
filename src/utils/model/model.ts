// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
/**
 * Ensure that any model codenames introduced here are also added to
 * scripts/excluded-strings.txt to avoid leaking them. Wrap any codename string
 * literals with process.env.USER_TYPE === 'ant' for Bun to remove the codenames
 * during dead code elimination
 */
import {
  getInferenceProfileBackingModelCached,
  getInitialMainLoopModel,
  getMainLoopModelOverride,
} from '../../bootstrap/state.js'
import {
  getSubscriptionType,
  hasAnthropicDirectApiKey,
  isClaudeAISubscriber,
  isEnterprisePAYGSubscriber,
  isMaxSubscriber,
  isProSubscriber,
  isTeamPremiumSubscriber,
} from '../auth.js'
import {
  has1mContext,
  hasNative1MContext,
  is1mContextDisabled,
  modelSupports1M,
} from '../context.js'
import { isEnvTruthy } from '../envUtils.js'
import { getModelStrings, resolveOverriddenModel } from './modelStrings.js'
import type { ModelKey } from './configs.js'
import { formatModelPricing, getOpus46CostTier } from '../modelCost.js'
import {
  getEffectiveSettingSource,
  getRelativeSettingsFilePathForSource,
  getSettings_DEPRECATED,
} from '../settings/settings.js'
import type { PermissionMode } from '../permissions/PermissionMode.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
  isFirstPartyLikeProvider,
} from './providers.js'
import { isFastModeSupportedByModel } from '../fastMode.js'
import { LIGHTNING_BOLT } from '../../constants/figures.js'
import { isModelAllowed } from './modelAllowlist.js'
import { type ModelAlias, isModelAlias } from './aliases.js'

export type ModelShortName = string
export type ModelName = string
export type ModelSetting = ModelName | ModelAlias | null

/**
 * The model for background side requests. ANTHROPIC_SMALL_FAST_MODEL wins;
 * without it or ANTHROPIC_DEFAULT_HAIKU_MODEL, providers other than the
 * first-party API (at its own base URL, or with a direct Anthropic API key) and
 * Claude Platform on AWS get the main loop model, as the default Haiku id may
 * not exist there.
 */
export function getSmallFastModel(): ModelName {
  if (process.env.ANTHROPIC_SMALL_FAST_MODEL) {
    return process.env.ANTHROPIC_SMALL_FAST_MODEL
  }
  const provider = getAPIProvider()
  const hasHaiku =
    (provider === 'firstParty' &&
      (isFirstPartyAnthropicBaseUrl() || hasAnthropicDirectApiKey())) ||
    provider === 'anthropicAws'
  if (!process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL && !hasHaiku) {
    return getMainLoopModel()
  }
  return getDefaultHaikuModel()
}

export function isNonCustomOpusModel(model: ModelName): boolean {
  const canonical = getCanonicalName(model)
  return (
    canonical === 'claude-opus-4-0' ||
    canonical === 'claude-opus-4-1' ||
    canonical === 'claude-opus-4-5' ||
    canonical === 'claude-opus-4-6' ||
    canonical === 'claude-opus-4-7'
  )
}

/**
 * Helper to get the model from /model (including via /config), the --model flag, environment variable,
 * or the saved settings. The returned value can be a model alias if that's what the user specified.
 * Undefined if the user didn't configure anything, in which case we fall back to
 * the default (null).
 *
 * Priority order within this function:
 * 1. Model override during session (from /model command) - highest priority
 * 2. Model override at startup (from --model flag)
 * 3. The model resolved at startup (--model, else the main-thread agent's
 *    model, else ANTHROPIC_MODEL or the settings model), so another session
 *    writing the user settings does not change this one
 * 4. ANTHROPIC_MODEL environment variable
 * 5. Settings (from user's saved settings)
 */
export function getUserSpecifiedModelSetting(): ModelSetting | undefined {
  let specifiedModel: ModelSetting | undefined

  const modelOverride = getMainLoopModelOverride()
  if (modelOverride !== undefined) {
    specifiedModel = modelOverride
  } else {
    // Startup records its choice, null (the default model) included; only
    // without one do the environment and the settings apply
    const initialModel = getInitialMainLoopModel()
    specifiedModel =
      initialModel !== undefined
        ? initialModel
        : (process.env.ANTHROPIC_MODEL ??
          getSettings_DEPRECATED()?.model ??
          undefined)
  }

  // Ignore the user-specified model if it's not in the availableModels allowlist.
  if (specifiedModel && !isModelAllowed(specifiedModel)) {
    return undefined
  }

  return specifiedModel
}

/**
 * Get the main loop model to use for the current session.
 *
 * Model Selection Priority Order:
 * 1. Model override during session (from /model command) - highest priority
 * 2. Model override at startup (from --model flag)
 * 3. The model resolved at startup (--model, else the main-thread agent's
 *    model, else ANTHROPIC_MODEL or the settings model)
 * 4. ANTHROPIC_MODEL environment variable
 * 5. Settings (from user's saved settings)
 * 6. Built-in default
 *
 * @returns The resolved model name to use
 */
export function getMainLoopModel(): ModelName {
  const model = getUserSpecifiedModelSetting()
  if (model !== undefined && model !== null) {
    return parseUserSpecifiedModel(model)
  }
  return getDefaultMainLoopModel()
}

export function getBestModel(): ModelName {
  return getDefaultOpusModel()
}

export const DEFAULT_3P_OPUS_KEY: ModelKey = 'opus46'
export const DEFAULT_3P_SONNET_KEY: ModelKey = 'sonnet45'
export const DEFAULT_3P_HAIKU_KEY: ModelKey = 'haiku45'

// @[MODEL LAUNCH]: Update the default Opus model (3P providers may lag so keep defaults unchanged).
export function getDefaultOpusModel(): ModelName {
  if (process.env.ANTHROPIC_DEFAULT_OPUS_MODEL) {
    return process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
  }
  // 3P providers (Bedrock, Vertex, Foundry) — kept as a separate branch
  // even when values match, since 3P availability lags firstParty and
  // these will diverge again at the next model launch.
  if (!isFirstPartyLikeProvider()) {
    return getModelStrings()[DEFAULT_3P_OPUS_KEY]
  }
  return getModelStrings().opus47
}

// @[MODEL LAUNCH]: Update the default Sonnet model (3P providers may lag so keep defaults unchanged).
export function getDefaultSonnetModel(): ModelName {
  if (process.env.ANTHROPIC_DEFAULT_SONNET_MODEL) {
    return process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
  }
  // Default to Sonnet 4.5 for 3P since they may not have 4.6 yet
  if (!isFirstPartyLikeProvider()) {
    return getModelStrings()[DEFAULT_3P_SONNET_KEY]
  }
  return getModelStrings().sonnet46
}

// @[MODEL LAUNCH]: Update the default Haiku model (3P providers may lag so keep defaults unchanged).
export function getDefaultHaikuModel(): ModelName {
  if (process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL) {
    return process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
  }

  // Haiku 4.5 is available on all platforms (first-party, Foundry, Bedrock, Vertex)
  return getModelStrings()[DEFAULT_3P_HAIKU_KEY]
}

/**
 * Get the model to use for runtime, depending on the runtime context.
 * @param params Subset of the runtime context to determine the model to use.
 * @returns The model to use
 */
export function getRuntimeMainLoopModel(params: {
  permissionMode: PermissionMode
  mainLoopModel: string
  exceeds200kTokens?: boolean
}): ModelName {
  const { permissionMode, mainLoopModel, exceeds200kTokens = false } = params

  // opusplan uses Opus in plan mode without [1m] suffix.
  if (
    getUserSpecifiedModelSetting() === 'opusplan' &&
    permissionMode === 'plan' &&
    !exceeds200kTokens
  ) {
    return getDefaultOpusModel()
  }

  // sonnetplan by default
  if (getUserSpecifiedModelSetting() === 'haiku' && permissionMode === 'plan') {
    return getDefaultSonnetModel()
  }

  return mainLoopModel
}

/**
 * Get the default main loop model setting.
 *
 * This handles the built-in default:
 * - Opus for Max, Team Premium and usage-based Enterprise subscribers
 * - Opus for PAYG users on a first-party-like provider
 * - Opus 4.7 on Mantle
 * - Sonnet for all other users (including Team Standard, Pro, other
 *   Enterprise and other providers)
 *
 * @returns The default model setting to use
 */
export function getDefaultMainLoopModelSetting(): ModelName | ModelAlias {
  // Ants default to defaultModel from flag config, or Opus 1M if not configured
  if (process.env.USER_TYPE === 'ant') {
    return (
      getAntModelOverrideConfig()?.defaultModel ??
      getDefaultOpusModel() + '[1m]'
    )
  }

  if (isClaudeAISubscriber()) {
    // Max, Team Premium and usage-based Enterprise get Opus as default
    if (
      isMaxSubscriber() ||
      isTeamPremiumSubscriber() ||
      isEnterprisePAYGSubscriber()
    ) {
      return getDefaultOpusModel() + (isOpus1mMergeEnabled() ? '[1m]' : '')
    }
  } else if (isFirstPartyLikeProvider()) {
    // PAYG on a first-party-like provider gets Opus too
    return getDefaultOpusModel() + (isOpus1mMergeEnabled() ? '[1m]' : '')
  }

  // Mantle gets Opus 4.7
  if (getAPIProvider() === 'mantle') {
    return getModelStrings().opus47
  }

  // PAYG (other 3P), other Enterprise, Team Standard, and Pro get Sonnet as
  // default. Note that PAYG (3P) may default to an older Sonnet model
  return getDefaultSonnetModel()
}

/**
 * Synchronous operation to get the default main loop model to use
 * (bypassing any user-specified values).
 */
export function getDefaultMainLoopModel(): ModelName {
  return parseUserSpecifiedModel(getDefaultMainLoopModelSetting())
}

// @[MODEL LAUNCH]: Add a canonical name mapping for the new model below.
/**
 * Pure string-match that strips date/provider suffixes from a first-party model
 * name. Input must already be a 1P-format ID (e.g. 'claude-3-7-sonnet-20250219',
 * 'us.anthropic.claude-opus-4-6-v1:0'). Does not touch settings, so safe at
 * module top-level (see MODEL_COSTS in modelCost.ts).
 */
export function firstPartyNameToCanonical(name: ModelName): ModelShortName {
  name = name.toLowerCase()
  // Special cases for Claude 4+ models to differentiate versions
  // Order matters: check more specific versions first (4-5 before 4)
  if (name.includes('claude-opus-4-7')) {
    return 'claude-opus-4-7'
  }
  if (name.includes('claude-opus-4-6')) {
    return 'claude-opus-4-6'
  }
  if (name.includes('claude-opus-4-5')) {
    return 'claude-opus-4-5'
  }
  if (name.includes('claude-opus-4-1')) {
    return 'claude-opus-4-1'
  }
  // 4.0 is the bare or dated name; a later single-digit minor version is not
  if (/claude-opus-4(?!-\d(?!\d))/.test(name)) {
    return 'claude-opus-4-0'
  }
  if (name.includes('claude-sonnet-4-6')) {
    return 'claude-sonnet-4-6'
  }
  if (name.includes('claude-sonnet-4-5')) {
    return 'claude-sonnet-4-5'
  }
  if (/claude-sonnet-4(?!-\d(?!\d))/.test(name)) {
    return 'claude-sonnet-4-0'
  }
  if (name.includes('claude-haiku-4-5')) {
    return 'claude-haiku-4-5'
  }
  // Claude 3.x models use a different naming scheme (claude-3-{family})
  if (name.includes('claude-3-7-sonnet')) {
    return 'claude-3-7-sonnet'
  }
  if (name.includes('claude-3-5-sonnet')) {
    return 'claude-3-5-sonnet'
  }
  if (name.includes('claude-3-5-haiku')) {
    return 'claude-3-5-haiku'
  }
  if (name.includes('claude-3-opus')) {
    return 'claude-3-opus'
  }
  if (name.includes('claude-3-sonnet')) {
    return 'claude-3-sonnet'
  }
  if (name.includes('claude-3-haiku')) {
    return 'claude-3-haiku'
  }
  // Fall back to the name without a trailing -YYYYMMDD date suffix
  return name.replace(/-\d{8}$/, '')
}

/**
 * Maps a full model string to a shorter canonical version that's unified across 1P and 3P providers.
 * For example, 'claude-3-5-haiku-20241022' and 'us.anthropic.claude-3-5-haiku-20241022-v1:0'
 * would both be mapped to 'claude-3-5-haiku'.
 * @param fullModelName The full model name (e.g., 'claude-3-5-haiku-20241022')
 * @returns The short name (e.g., 'claude-3-5-haiku') if found, or the original name if no mapping exists
 */
export function getCanonicalName(fullModelName: ModelName): ModelShortName {
  // Resolve overridden model IDs (e.g. Bedrock ARNs) back to canonical names.
  // resolved is always a 1P-format ID, so firstPartyNameToCanonical can handle it.
  const resolved = resolveOverriddenModel(fullModelName)
  if (resolved !== fullModelName) {
    return firstPartyNameToCanonical(resolved)
  }
  // Bedrock application inference profiles: use the model behind the profile,
  // once it has been looked up
  if (fullModelName.includes('application-inference-profile')) {
    const backingModel = getInferenceProfileBackingModelCached(
      normalizeModelStringForAPI(fullModelName),
    )
    if (backingModel) {
      return firstPartyNameToCanonical(backingModel)
    }
  }
  return firstPartyNameToCanonical(resolved)
}

// Models counted at 4 bytes per token; the others are counted at 3
const FOUR_BYTES_PER_TOKEN_MODELS: ReadonlySet<string> = new Set([
  'claude-3-opus',
  'claude-3-sonnet',
  'claude-3-haiku',
  'claude-3-5-sonnet',
  'claude-3-5-haiku',
  'claude-3-7-sonnet',
  'claude-opus-4-0',
  'claude-opus-4-1',
  'claude-opus-4-5',
  'claude-opus-4-6',
  'claude-sonnet-4-0',
  'claude-sonnet-4-5',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
])

/**
 * Bytes per token to assume when estimating token counts for `model`: 4 for
 * the models above and when no model is given, 3 for any other model.
 */
export function bytesPerTokenForModel(
  model: string | null | undefined,
): number {
  if (!model) return 4
  const resolved = parseUserSpecifiedModel(model)
  const name = getCanonicalName(resolved)
    .replace(/\[1m\]$/, '')
    .replace(/[._]/g, '-')
  return FOUR_BYTES_PER_TOKEN_MODELS.has(name) ? 4 : 3
}

// @[MODEL LAUNCH]: Update the default model description strings shown to users.
export function getClaudeAiUserDefaultModelDescription(
  fastMode = false,
): string {
  if (
    isMaxSubscriber() ||
    isTeamPremiumSubscriber() ||
    isEnterprisePAYGSubscriber()
  ) {
    const opus = getDefaultOpusModel()
    const opusName =
      getMarketingNameForModel(normalizeModelStringForAPI(opus)) ?? 'Opus'
    const showFastPricing = fastMode && isFastModeSupportedByModel(opus)
    if (isOpus1mMergeEnabled()) {
      return `${opusName} with 1M context · Most capable for complex work${showFastPricing ? getOpusPricingSuffix(true) : ''}`
    }
    return `${opusName} · Most capable for complex work${showFastPricing ? getOpusPricingSuffix(true) : ''}`
  }
  const sonnetName =
    getMarketingNameForModel(
      normalizeModelStringForAPI(getDefaultSonnetModel()),
    ) ?? 'Sonnet'
  return `${sonnetName} · Best for everyday tasks`
}

export function renderDefaultModelSetting(
  setting: ModelName | ModelAlias,
): string {
  if (setting === 'opusplan') {
    return 'Opus in plan mode, else Sonnet'
  }
  return renderModelName(parseUserSpecifiedModel(setting))
}

export function getOpusPricingSuffix(fastMode: boolean): string {
  if (getAPIProvider() !== 'firstParty') return ''
  const pricing = formatModelPricing(getOpus46CostTier(fastMode))
  const fastModeIndicator = fastMode ? ` (${LIGHTNING_BOLT})` : ''
  return ` ·${fastModeIndicator} ${pricing}`
}

export function isOpus1mMergeEnabled(): boolean {
  if (
    is1mContextDisabled() ||
    isProSubscriber() ||
    getAPIProvider() !== 'firstParty'
  ) {
    return false
  }
  // Fail closed when a subscriber's subscription type is unknown. The VS Code
  // config-loading subprocess can have OAuth tokens with valid scopes but no
  // subscriptionType field (stale or partial refresh). Without this guard,
  // isProSubscriber() returns false for such users and the merge leaks
  // opus[1m] into the model dropdown — the API then rejects it with a
  // misleading "rate limit reached" error.
  if (isClaudeAISubscriber() && getSubscriptionType() === null) {
    return false
  }
  return true
}

export function renderModelSetting(setting: ModelName | ModelAlias): string {
  if (setting === 'opusplan') {
    return 'Opus Plan'
  }
  if (isModelAlias(setting)) {
    return renderModelName(parseUserSpecifiedModel(setting))
  }
  return renderModelName(setting)
}

/**
 * " (from …)" when the model setting comes from project or managed settings,
 * "" otherwise (including when --model, /model or ANTHROPIC_MODEL chose it).
 */
export function getModelSourceAnnotation(): string {
  if (getMainLoopModelOverride() !== undefined) return ''
  if (process.env.ANTHROPIC_MODEL) return ''
  switch (getEffectiveSettingSource('model')) {
    case 'projectSettings':
      return ` (from ${getRelativeSettingsFilePathForSource('projectSettings')})`
    case 'policySettings':
      return ' (from managed settings)'
    default:
      return ''
  }
}

// @[MODEL LAUNCH]: Add display name cases for the new model (base + [1m] variant if applicable).
/**
 * Returns a human-readable display name for known public models, or null
 * if the model is not recognized as a public model.
 */
export function getPublicModelDisplayName(model: ModelName): string | null {
  const suffix = model.endsWith('[1m]') ? ' (1M context)' : ''
  switch (getCanonicalName(model)) {
    case 'claude-opus-4-7':
      return 'Opus 4.7' + suffix
    case 'claude-opus-4-6':
      return 'Opus 4.6' + suffix
    case 'claude-opus-4-5':
      return 'Opus 4.5' + suffix
    case 'claude-opus-4-1':
      return 'Opus 4.1' + suffix
    case 'claude-opus-4-0':
      return 'Opus 4' + suffix
    case 'claude-sonnet-4-6':
      return 'Sonnet 4.6' + suffix
    case 'claude-sonnet-4-5':
      return 'Sonnet 4.5' + suffix
    case 'claude-sonnet-4-0':
      return 'Sonnet 4' + suffix
    case 'claude-3-7-sonnet':
      return 'Sonnet 3.7'
    case 'claude-3-5-sonnet':
      return 'Sonnet 3.5'
    case 'claude-haiku-4-5':
      return 'Haiku 4.5' + suffix
    case 'claude-3-5-haiku':
      return 'Haiku 3.5'
    default:
      return null
  }
}

function maskModelCodename(baseName: string): string {
  // Mask only the first dash-separated segment (the codename), preserve the rest
  // e.g. capybara-v2-fast → cap*****-v2-fast
  const [codename = '', ...rest] = baseName.split('-')
  const masked =
    codename.slice(0, 3) + '*'.repeat(Math.max(0, codename.length - 3))
  return [masked, ...rest].join('-')
}

export function renderModelName(model: ModelName): string {
  const publicName = getPublicModelDisplayName(model)
  if (publicName) {
    return publicName
  }
  if (process.env.USER_TYPE === 'ant') {
    const resolved = parseUserSpecifiedModel(model)
    const antModel = resolveAntModel(model)
    if (antModel) {
      const baseName = antModel.model.replace(/\[1m\]$/i, '')
      const masked = maskModelCodename(baseName)
      const suffix = has1mContext(resolved) ? '[1m]' : ''
      return masked + suffix
    }
    if (resolved !== model) {
      return `${model} (${resolved})`
    }
    return resolved
  }
  return model
}

/**
 * Returns a safe author name for public display (e.g., in git commit trailers).
 * Returns "Claude {ModelName}" for publicly known models, or "Claude ({model})"
 * for unknown/internal models so the exact model name is preserved.
 *
 * @param model The full model name
 * @returns "Claude {ModelName}" for public models, or "Claude ({model})" for non-public models
 */
export function getPublicModelName(model: ModelName): string {
  const publicName = getPublicModelDisplayName(model)
  if (publicName) {
    return `Claude ${publicName}`
  }
  return `Claude (${model})`
}

/**
 * Returns a full model name for use in this session, possibly after resolving
 * a model alias.
 *
 * This function intentionally does not support version numbers to align with
 * the model switcher.
 *
 * Supports [1m] suffix on any model alias (e.g., haiku[1m], sonnet[1m]) to enable
 * 1M context window without requiring each variant to be in MODEL_ALIASES.
 *
 * @param modelInput The model alias or name provided by the user.
 */
export function parseUserSpecifiedModel(
  modelInput: ModelName | ModelAlias,
): ModelName {
  const modelInputTrimmed = modelInput.trim()
  const normalizedModel = modelInputTrimmed.toLowerCase()

  const has1mTag = has1mContext(normalizedModel)
  const modelString = has1mTag
    ? normalizedModel.replace(/\[1m]$/i, '').trim()
    : normalizedModel

  if (isModelAlias(modelString)) {
    switch (modelString) {
      case 'opusplan':
        return getDefaultSonnetModel() + (has1mTag ? '[1m]' : '') // Sonnet is default, Opus in plan mode
      case 'sonnet':
        return getDefaultSonnetModel() + (has1mTag ? '[1m]' : '')
      case 'haiku':
        return getDefaultHaikuModel() + (has1mTag ? '[1m]' : '')
      case 'opus':
        return getDefaultOpusModel() + (has1mTag ? '[1m]' : '')
      case 'best':
        return getBestModel()
      default:
    }
  }

  // Opus 4/4.1 are no longer available on the first-party API (same as
  // Claude.ai) — silently remap to the current Opus default. The 'opus'
  // alias already resolves to 4.7, so the only users on these explicit
  // strings pinned them in settings/env/--model/SDK before 4.5 launched.
  // 3P providers may not yet have 4.6 capacity, so pass through unchanged.
  if (
    isFirstPartyLikeProvider() &&
    isLegacyOpusFirstParty(modelString) &&
    isLegacyModelRemapEnabled()
  ) {
    return getDefaultOpusModel() + (has1mTag ? '[1m]' : '')
  }

  if (process.env.USER_TYPE === 'ant') {
    const has1mAntTag = has1mContext(normalizedModel)
    const baseAntModel = normalizedModel.replace(/\[1m]$/i, '').trim()

    const antModel = resolveAntModel(baseAntModel)
    if (antModel) {
      const suffix = has1mAntTag ? '[1m]' : ''
      return antModel.model + suffix
    }

    // Fall through to the alias string if we cannot load the config. The API calls
    // will fail with this string, but we should hear about it through feedback and
    // can tell the user to restart/wait for flag cache refresh to get the latest values.
  }

  // Preserve original case for custom model names (e.g., Azure Foundry deployment IDs)
  // Only strip [1m] suffix if present, maintaining case of the base model
  if (has1mTag) {
    return modelInputTrimmed.replace(/\[1m\]$/i, '').trim() + '[1m]'
  }
  return modelInputTrimmed
}

/**
 * Resolves a skill's `model:` frontmatter against the current model, carrying
 * the `[1m]` suffix over when the target family supports it.
 *
 * A skill author writing `model: opus` means "use opus-class reasoning" — not
 * "downgrade to 200K". If the user is on opus[1m] at 230K tokens and invokes a
 * skill with `model: opus`, passing the bare alias through drops the effective
 * context window from 1M to 200K, which trips autocompact at 23% apparent usage
 * and surfaces "Context limit reached" even though nothing overflowed.
 *
 * We only carry [1m] when the target actually supports it (sonnet/opus). A skill
 * with `model: haiku` on a 1M session still downgrades — haiku has no 1M variant,
 * so the autocompact that follows is correct. Skills that already specify [1m]
 * are left untouched.
 *
 * A model with a native 1M window (Opus 4.7) also makes this a 1M session, and
 * such a target needs no suffix.
 */
export function resolveSkillModelOverride(
  skillModel: string,
  currentModel: string,
): string {
  const is1mSession =
    has1mContext(currentModel) || hasNative1MContext(currentModel)
  if (has1mContext(skillModel) || !is1mSession) {
    return skillModel
  }
  // modelSupports1M matches on canonical IDs ('claude-opus-4-6', 'claude-sonnet-4-0');
  // a bare 'opus' alias falls through getCanonicalName unmatched. Resolve first.
  const resolved = parseUserSpecifiedModel(skillModel)
  if (hasNative1MContext(resolved)) {
    return resolved
  }
  if (modelSupports1M(resolved)) {
    return skillModel + '[1m]'
  }
  return skillModel
}

const LEGACY_OPUS_FIRSTPARTY = [
  'claude-opus-4-20250514',
  'claude-opus-4-1-20250805',
  'claude-opus-4-0',
  'claude-opus-4-1',
]

export function isLegacyOpusFirstParty(model: string): boolean {
  return LEGACY_OPUS_FIRSTPARTY.includes(model)
}

/**
 * Opt-out for the legacy Opus 4.0/4.1 → current Opus remap.
 */
export function isLegacyModelRemapEnabled(): boolean {
  return !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP)
}

export function modelDisplayString(model: ModelSetting): string {
  if (model === null) {
    if (process.env.USER_TYPE === 'ant') {
      return `Default for Ants (${renderDefaultModelSetting(getDefaultMainLoopModelSetting())})`
    } else if (isClaudeAISubscriber()) {
      return `Default (${getClaudeAiUserDefaultModelDescription()})`
    }
    return `Default (${getDefaultMainLoopModel()})`
  }
  const resolvedModel = parseUserSpecifiedModel(model)
  return model === resolvedModel ? resolvedModel : `${model} (${resolvedModel})`
}

// @[MODEL LAUNCH]: Add a marketing name mapping for the new model below.
export function getMarketingNameForModel(modelId: string): string | undefined {
  if (getAPIProvider() === 'foundry') {
    // deployment ID is user-defined in Foundry, so it may have no relation to the actual model
    return undefined
  }

  const has1m = modelId.toLowerCase().includes('[1m]')
  const canonical = getCanonicalName(modelId)

  if (canonical === 'claude-opus-4-7') {
    return has1m ? 'Opus 4.7 (1M context)' : 'Opus 4.7'
  }
  if (canonical === 'claude-opus-4-6') {
    return has1m ? 'Opus 4.6 (1M context)' : 'Opus 4.6'
  }
  if (canonical === 'claude-opus-4-5') {
    return 'Opus 4.5'
  }
  if (canonical === 'claude-opus-4-1') {
    return 'Opus 4.1'
  }
  if (canonical === 'claude-opus-4-0') {
    return 'Opus 4'
  }
  if (canonical === 'claude-sonnet-4-6') {
    return has1m ? 'Sonnet 4.6 (1M context)' : 'Sonnet 4.6'
  }
  if (canonical === 'claude-sonnet-4-5') {
    return has1m ? 'Sonnet 4.5 (1M context)' : 'Sonnet 4.5'
  }
  if (canonical === 'claude-sonnet-4-0') {
    return has1m ? 'Sonnet 4 (1M context)' : 'Sonnet 4'
  }
  if (canonical === 'claude-3-7-sonnet') {
    return 'Claude 3.7 Sonnet'
  }
  if (canonical === 'claude-3-5-sonnet') {
    return 'Claude 3.5 Sonnet'
  }
  if (canonical === 'claude-haiku-4-5') {
    return 'Haiku 4.5'
  }
  if (canonical === 'claude-3-5-haiku') {
    return 'Claude 3.5 Haiku'
  }

  return undefined
}

export function normalizeModelStringForAPI(model: string): string {
  return model.replace(/\[(1|2)m\]/gi, '')
}
