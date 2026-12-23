// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import { CONTEXT_1M_BETA_HEADER } from '../constants/betas.js'
import { getGlobalConfig } from './config.js'
import { isEnvTruthy } from './envUtils.js'
import { getCanonicalName } from './model/model.js'
import { getModelCapability } from './model/modelCapabilities.js'
import {
  getAPIProviderForModel,
  isFirstPartyFeatureProvider,
} from './model/providers.js'

// Model context window size (200k tokens for all models right now)
export const MODEL_CONTEXT_WINDOW_DEFAULT = 200_000

// Maximum output tokens for compact operations
export const COMPACT_MAX_OUTPUT_TOKENS = 20_000

// Default max output tokens
const MAX_OUTPUT_TOKENS_DEFAULT = 32_000
const MAX_OUTPUT_TOKENS_UPPER_LIMIT = 128_000

// Capped default for slot-reservation optimization. BQ p99 output = 4,911
// tokens, so 32k/64k defaults over-reserve 8-16× slot capacity. With the cap
// enabled, <1% of requests hit the limit; those get one clean retry at the
// model's uncapped output limit (see query.ts max_output_tokens_escalate).
// Cap is applied in claude.ts:getMaxOutputTokensForModel to avoid the
// growthbook→betas→context import cycle.
export const CAPPED_DEFAULT_MAX_TOKENS = 8_000

/**
 * Check if 1M context is disabled via environment variable.
 * Used by C4E admins to disable 1M context for HIPAA compliance.
 */
export function is1mContextDisabled(): boolean {
  return isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT)
}

export function has1mContext(model: string): boolean {
  if (is1mContextDisabled()) {
    return false
  }
  return /\[1m\]/i.test(model)
}

// Opus 4.7 has a native 1M context window: no [1m] suffix or beta needed
export function hasNative1MContext(model: string): boolean {
  if (is1mContextDisabled()) {
    return false
  }
  return getCanonicalName(model) === 'claude-opus-4-7'
}

// @[MODEL LAUNCH]: Update these lists if the new model supports 1M context
export function modelSupports1M(model: string): boolean {
  if (is1mContextDisabled()) {
    return false
  }
  const canonical = getCanonicalName(model)
  if (
    canonical.includes('claude-3-') ||
    canonical === 'claude-opus-4-0' ||
    canonical === 'claude-opus-4-1' ||
    canonical === 'claude-opus-4-5' ||
    canonical === 'claude-haiku-4-5'
  ) {
    return false
  }
  if (
    canonical === 'claude-opus-4-7' ||
    canonical === 'claude-opus-4-6' ||
    canonical === 'claude-sonnet-4-6' ||
    canonical === 'claude-sonnet-4-5' ||
    canonical === 'claude-sonnet-4-0'
  ) {
    return true
  }
  return isFirstPartyFeatureProvider(getAPIProviderForModel(model))
}

export function getContextWindowForModel(
  model: string,
  betas?: string[],
): number {
  // Allow override via environment variable (ant-only, or when DISABLE_COMPACT is set)
  // This takes precedence over all other context window resolution, including 1M detection,
  // so users can cap the effective context window for local decisions (auto-compact, etc.)
  // while still using a 1M-capable endpoint.
  if (
    (process.env.USER_TYPE === 'ant' ||
      isEnvTruthy(process.env.DISABLE_COMPACT)) &&
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS
  ) {
    const override = parseInt(process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, 10)
    if (!isNaN(override) && override > 0) {
      return override
    }
  }

  // [1m] suffix — explicit client-side opt-in, respected over all detection
  if (has1mContext(model)) {
    return 1_000_000
  }

  if (betas?.includes(CONTEXT_1M_BETA_HEADER) && modelSupports1M(model)) {
    return 1_000_000
  }
  if (hasNative1MContext(model)) {
    return 1_000_000
  }
  const sonnetWindow = getSonnetContextWindowOverride(model)
  if (sonnetWindow !== null) {
    return sonnetWindow
  }
  if (process.env.USER_TYPE === 'ant') {
    const antModel = resolveAntModel(model)
    if (antModel?.contextWindow) {
      return antModel.contextWindow
    }
  }
  return MODEL_CONTEXT_WINDOW_DEFAULT
}

// Context window size served in clientDataCache.kelp_forest_sonnet, or null
export function getSonnetContextWindowOverride(model: string): number | null {
  if (is1mContextDisabled()) {
    return null
  }
  // Only applies to sonnet 4.6 without an explicit [1m] suffix
  if (has1mContext(model)) {
    return null
  }
  if (getCanonicalName(model) !== 'claude-sonnet-4-6') {
    return null
  }
  const value = getGlobalConfig().clientDataCache?.['kelp_forest_sonnet']
  if (typeof value !== 'string') {
    return null
  }
  const tokens = parseInt(value, 10)
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return null
  }
  return tokens
}

/**
 * Calculate context window usage percentage from token usage data.
 * Returns used and remaining percentages, or null values if no usage data.
 */
export function calculateContextPercentages(
  currentUsage: {
    input_tokens: number
    cache_creation_input_tokens: number
    cache_read_input_tokens: number
  } | null,
  contextWindowSize: number,
): { used: number | null; remaining: number | null } {
  if (!currentUsage) {
    return { used: null, remaining: null }
  }

  const totalInputTokens =
    currentUsage.input_tokens +
    currentUsage.cache_creation_input_tokens +
    currentUsage.cache_read_input_tokens

  const usedPercentage = Math.round(
    (totalInputTokens / contextWindowSize) * 100,
  )
  const clampedUsed = Math.min(100, Math.max(0, usedPercentage))

  return {
    used: clampedUsed,
    remaining: 100 - clampedUsed,
  }
}

/**
 * Returns the model's default and upper limit for max output tokens.
 */
export function getModelMaxOutputTokens(model: string): {
  default: number
  upperLimit: number
} {
  let defaultTokens: number
  let upperLimit: number

  if (process.env.USER_TYPE === 'ant') {
    const antModel = resolveAntModel(model.toLowerCase())
    if (antModel) {
      defaultTokens = antModel.defaultMaxTokens ?? MAX_OUTPUT_TOKENS_DEFAULT
      upperLimit = antModel.upperMaxTokensLimit ?? MAX_OUTPUT_TOKENS_UPPER_LIMIT
      return { default: defaultTokens, upperLimit }
    }
  }

  const m = getCanonicalName(model)

  if (m === 'claude-opus-4-7') {
    defaultTokens = 64_000
    upperLimit = 128_000
  } else if (m === 'claude-sonnet-4-6') {
    defaultTokens = 32_000
    upperLimit = 128_000
  } else if (m === 'claude-opus-4-6') {
    defaultTokens = 64_000
    upperLimit = 128_000
  } else if (
    m === 'claude-opus-4-5' ||
    m === 'claude-sonnet-4-0' ||
    m === 'claude-sonnet-4-5' ||
    m === 'claude-haiku-4-5'
  ) {
    defaultTokens = 32_000
    upperLimit = 64_000
  } else if (m === 'claude-opus-4-1' || m === 'claude-opus-4-0') {
    defaultTokens = 32_000
    upperLimit = 32_000
  } else if (m === 'claude-3-opus') {
    defaultTokens = 4_096
    upperLimit = 4_096
  } else if (m === 'claude-3-sonnet') {
    defaultTokens = 8_192
    upperLimit = 8_192
  } else if (m === 'claude-3-haiku') {
    defaultTokens = 4_096
    upperLimit = 4_096
  } else if (m === 'claude-3-5-sonnet' || m === 'claude-3-5-haiku') {
    defaultTokens = 8_192
    upperLimit = 8_192
  } else if (m === 'claude-3-7-sonnet') {
    defaultTokens = 32_000
    upperLimit = 64_000
  } else {
    defaultTokens = MAX_OUTPUT_TOKENS_DEFAULT
    upperLimit = MAX_OUTPUT_TOKENS_UPPER_LIMIT
  }

  const cap = getModelCapability(model)
  if (cap?.max_tokens && cap.max_tokens >= 4_096) {
    upperLimit = cap.max_tokens
    defaultTokens = Math.min(defaultTokens, upperLimit)
  }

  return { default: defaultTokens, upperLimit }
}

/**
 * Returns the max thinking budget tokens for a given model. The max
 * thinking tokens should be strictly less than the max output tokens.
 *
 * Deprecated since newer models use adaptive thinking rather than a
 * strict thinking token budget.
 */
export function getMaxThinkingTokensForModel(model: string): number {
  return getModelMaxOutputTokens(model).upperLimit - 1
}
