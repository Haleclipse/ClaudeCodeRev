import { feature } from 'bun:bundle'
import memoize from 'lodash-es/memoize.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { getIsNonInteractiveSession, getSdkBetas } from '../bootstrap/state.js'
import {
  BEDROCK_EXTRA_PARAMS_HEADERS,
  type BetaHeader,
  claudeCodeBeta,
  cliInternalBeta,
  contextManagementBeta,
  effortBeta,
  getBetaByHeader,
  interleavedThinkingBeta,
  longContextBeta,
  midConversationSystemBeta,
  oauthAuthBeta,
  promptCachingScopeBeta,
  redactThinkingBeta,
  structuredOutputsBeta,
  summarizeConnectorTextBeta,
  toBetaHeader,
  toHeaderStrings,
  toolSearchBeta1P,
  toolSearchBeta3P,
  webSearchBeta,
} from '../constants/betas.js'
import {
  getAnthropicApiKey,
  isClaudeAISubscriber,
  isMaxSubscriber,
  shouldUseWIFAuth,
} from './auth.js'
import { getGlobalConfig } from './config.js'
import { has1mContext } from './context.js'
import { logForDebugging } from './debug.js'
import { isEnvDefinedFalsy, isEnvTruthy } from './envUtils.js'
import { getCanonicalName } from './model/model.js'
import { get3PModelCapabilityOverride } from './model/modelSupportOverrides.js'
import {
  getAPIProvider,
  getAPIProviderForModel,
  isFirstPartyAnthropicBaseUrl,
  isFirstPartyFeatureProvider,
} from './model/providers.js'
import { getInitialSettings } from './settings/settings.js'

/**
 * SDK-provided betas that are allowed for API key users.
 * Only betas in this list can be passed via SDK options.
 */
const ALLOWED_SDK_BETAS = new Set([longContextBeta])

/**
 * Filter betas to only include those in the allowlist.
 * Returns allowed and disallowed betas separately.
 */
function partitionBetasByAllowlist(betas: string[]): {
  allowed: string[]
  disallowed: string[]
} {
  const allowed: string[] = []
  const disallowed: string[] = []
  for (const beta of betas) {
    const entry = getBetaByHeader(beta)
    if (entry && ALLOWED_SDK_BETAS.has(entry)) {
      allowed.push(beta)
    } else {
      disallowed.push(beta)
    }
  }
  return { allowed, disallowed }
}

/**
 * Filter SDK betas to only include allowed ones.
 * Warns about disallowed betas and subscriber restrictions.
 * Returns undefined if no valid betas remain or if user is a subscriber.
 */
export function filterAllowedSdkBetas(
  sdkBetas: string[] | undefined,
): string[] | undefined {
  if (!sdkBetas || sdkBetas.length === 0) {
    return undefined
  }

  if (isClaudeAISubscriber()) {
    // biome-ignore lint/suspicious/noConsole: intentional warning
    console.warn(
      'Warning: Custom betas are only available for API key users. Ignoring provided betas.',
    )
    return undefined
  }

  const { allowed, disallowed } = partitionBetasByAllowlist(sdkBetas)
  for (const beta of disallowed) {
    // biome-ignore lint/suspicious/noConsole: intentional warning
    console.warn(
      `Warning: Beta header '${beta}' is not allowed. Only the following betas are supported: ${toHeaderStrings([...ALLOWED_SDK_BETAS]).join(', ')}`,
    )
  }
  return allowed.length > 0 ? allowed : undefined
}

// Generally, foundry supports all 1P features;
// however out of an abundance of caution, we do not enable any which are behind an experiment

export function modelSupportsISP(model: string): boolean {
  const supported3P = get3PModelCapabilityOverride(
    model,
    'interleaved_thinking',
  )
  if (supported3P !== undefined) {
    return supported3P
  }
  const canonical = getCanonicalName(model)
  const provider = getAPIProviderForModel(model)
  // Foundry supports interleaved thinking for all models
  if (provider === 'foundry') {
    return true
  }
  if (isFirstPartyFeatureProvider(provider)) {
    return !canonical.includes('claude-3-')
  }
  if (canonical === 'claude-haiku-4-5' || canonical.includes('claude-3-')) {
    return false
  }
  return true
}

function vertexModelSupportsWebSearch(model: string): boolean {
  const canonical = getCanonicalName(model)
  // Web search only supported on Claude 4.0+ models on Vertex
  return (
    canonical === 'claude-opus-4-0' ||
    canonical === 'claude-opus-4-1' ||
    canonical === 'claude-opus-4-5' ||
    canonical === 'claude-opus-4-6' ||
    canonical === 'claude-opus-4-7' ||
    canonical === 'claude-sonnet-4-0' ||
    canonical === 'claude-sonnet-4-5' ||
    canonical === 'claude-sonnet-4-6' ||
    canonical === 'claude-haiku-4-5'
  )
}

// Context management is supported on Claude 4+ models
export function modelSupportsContextManagement(model: string): boolean {
  const canonical = getCanonicalName(model)
  const provider = getAPIProviderForModel(model)
  if (provider === 'foundry') {
    return true
  }
  if (isFirstPartyFeatureProvider(provider)) {
    return !canonical.includes('claude-3-')
  }
  return (
    canonical === 'claude-opus-4-0' ||
    canonical === 'claude-opus-4-1' ||
    canonical === 'claude-opus-4-5' ||
    canonical === 'claude-opus-4-6' ||
    canonical === 'claude-opus-4-7' ||
    canonical === 'claude-sonnet-4-0' ||
    canonical === 'claude-sonnet-4-5' ||
    canonical === 'claude-sonnet-4-6' ||
    canonical === 'claude-haiku-4-5'
  )
}

// @[MODEL LAUNCH]: Exclude the new model ID here if it lacks structured outputs.
export function modelSupportsStructuredOutputs(model: string): boolean {
  const canonical = getCanonicalName(model)
  // Structured outputs only supported on firstParty, Claude Platform on AWS,
  // Foundry and Mantle (not Bedrock/Vertex yet)
  if (!isFirstPartyFeatureProvider(getAPIProviderForModel(model))) {
    return false
  }
  if (
    canonical.includes('claude-3-') ||
    canonical === 'claude-opus-4-0' ||
    canonical === 'claude-sonnet-4-0'
  ) {
    return false
  }
  return true
}

/**
 * Whether the model accepts the `temperature` sampling parameter.
 * A third-party capability override wins; otherwise only the models listed
 * here take it. Opus 4.7 rejects requests that include it with a 400.
 */
export function modelSupportsTemperature(model: string): boolean {
  const supported3P = get3PModelCapabilityOverride(model, 'temperature')
  if (supported3P !== undefined) {
    return supported3P
  }
  const canonical = getCanonicalName(model)
  if (
    canonical.includes('claude-3-') ||
    canonical === 'claude-opus-4-0' ||
    canonical === 'claude-opus-4-1' ||
    canonical === 'claude-opus-4-5' ||
    canonical === 'claude-opus-4-6' ||
    canonical === 'claude-sonnet-4-0' ||
    canonical === 'claude-sonnet-4-5' ||
    canonical === 'claude-sonnet-4-6' ||
    canonical === 'claude-haiku-4-5'
  ) {
    return true
  }
  return false
}

// @[MODEL LAUNCH]: Add the new model if it supports auto mode (specifically PI probes) — ask in #proj-claude-code-safety-research.
export function modelSupportsAutoMode(model: string): boolean {
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    const m = getCanonicalName(model)
    // GrowthBook override: tengu_auto_mode_config.allowModels force-enables
    // auto mode for listed models, bypassing the provider check and the
    // denylist/allowlist below.
    // Exact model IDs (e.g. "claude-strudel-v6-p") match only that model;
    // canonical names (e.g. "claude-strudel") match the whole family; "*"
    // matches every model.
    const config = getFeatureValue_CACHED_MAY_BE_STALE<{
      allowModels?: string[]
    }>('tengu_auto_mode_config', {})
    const rawLower = model.toLowerCase()
    if (
      config?.allowModels?.some(
        am =>
          am === '*' ||
          am.toLowerCase() === rawLower ||
          am.toLowerCase() === m,
      )
    ) {
      return true
    }
    const provider = getAPIProvider()
    // External: firstParty / Claude Platform on AWS only (PI probes not wired
    // for Bedrock/Vertex/Foundry yet). Checked after allowModels, so the GB
    // override can enable auto mode on other providers.
    if (
      process.env.USER_TYPE !== 'ant' &&
      provider !== 'firstParty' &&
      provider !== 'anthropicAws'
    ) {
      return false
    }
    if (process.env.USER_TYPE === 'ant') {
      // Denylist: block known-unsupported claude models, allow everything else (ant-internal models etc.)
      if (m.includes('claude-3-')) return false
      // claude-*-4 not followed by -[6-9]: blocks bare -4, -4-YYYYMMDD, -4@, -4-0 thru -4-5
      if (/claude-(opus|sonnet|haiku)-4(?!-[6-9])/.test(m)) return false
      return true
    }
    // External allowlist (firstParty already checked above).
    if (isMaxSubscriber()) return /^claude-opus-4-7/.test(m)
    return /^claude-(opus|sonnet)-4-6/.test(m) || /^claude-opus-4-7/.test(m)
  }
  return false
}

/**
 * Get the correct tool search beta header for the current API provider.
 * - Claude API / Foundry: advanced-tool-use-2025-11-20
 * - Vertex AI / Bedrock / Mantle: tool-search-tool-2025-10-19
 */
export function getToolSearchBetaHeader(): BetaHeader {
  const provider = getAPIProvider()
  if (
    provider === 'vertex' ||
    provider === 'bedrock' ||
    provider === 'mantle'
  ) {
    return toolSearchBeta3P
  }
  return toolSearchBeta1P
}

/**
 * Providers that take first-party-only betas: the first-party API, Claude
 * Platform on AWS and Foundry.
 */
function isFirstPartyBetaProvider(): boolean {
  const provider = getAPIProvider()
  return (
    provider === 'firstParty' ||
    provider === 'anthropicAws' ||
    provider === 'foundry'
  )
}

/**
 * Check if experimental betas should be included.
 * These are betas that are only available on firstParty provider
 * and may not be supported by proxies or other providers.
 */
export function shouldIncludeFirstPartyOnlyBetas(): boolean {
  return (
    isFirstPartyBetaProvider() &&
    !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS)
  )
}

/**
 * Whether this model takes system messages in the middle of the conversation:
 * first-party providers only, and a first-party base URL unless
 * CLAUDE_CODE_MID_CONVERSATION_SYSTEM is set to any non-empty value. Then the
 * canonical model name contains CLAUDE_CODE_MID_CONVERSATION_SYSTEM, or else the
 * client data's tengu_fennel_kite_model (when that is a non-empty string, it
 * decides), or else the tengu_fennel_kite_model config value
 */
export const isMidConversationSystemEnabled = memoize(
  (model: string): boolean => {
    {
      if (
        !shouldIncludeFirstPartyOnlyBetas() ||
        (!isFirstPartyAnthropicBaseUrl() &&
          !process.env.CLAUDE_CODE_MID_CONVERSATION_SYSTEM) ||
        !isFirstPartyFeatureProvider(getAPIProviderForModel(model))
      ) {
        return false
      }
      const canonical = getCanonicalName(model)
      const envModel = process.env.CLAUDE_CODE_MID_CONVERSATION_SYSTEM
      if (envModel && canonical.includes(envModel)) return true
      const clientModel =
        getGlobalConfig().clientDataCache?.tengu_fennel_kite_model
      if (
        typeof clientModel === 'string' &&
        clientModel !== '' &&
        clientModel !== null
      ) {
        return canonical.includes(clientModel)
      }
      const configModel = getFeatureValue_CACHED_MAY_BE_STALE(
        'tengu_fennel_kite_model',
        '',
      )
      return configModel !== '' && canonical.includes(configModel)
    }
    return false
  },
)

/**
 * Global-scope prompt caching is firstParty only. Foundry is excluded because
 * GrowthBook never bucketed Foundry users into the rollout experiment — the
 * treatment data is firstParty-only.
 */
export function shouldUseGlobalCacheScope(): boolean {
  if (!shouldIncludeFirstPartyOnlyBetas()) return false
  if (!isFirstPartyAnthropicBaseUrl()) return false
  const provider = getAPIProvider()
  return provider === 'firstParty' || provider === 'anthropicAws'
}

export const getAllModelBetas = memoize((model: string): BetaHeader[] => {
  const betaHeaders: BetaHeader[] = []
  const isHaiku = getCanonicalName(model).includes('haiku')
  const provider = getAPIProvider()
  const includeFirstPartyOnlyBetas = shouldIncludeFirstPartyOnlyBetas()

  if (!isHaiku) {
    betaHeaders.push(claudeCodeBeta)
    if (
      process.env.USER_TYPE === 'ant' &&
      process.env.CLAUDE_CODE_ENTRYPOINT === 'cli'
    ) {
      if (cliInternalBeta) {
        betaHeaders.push(cliInternalBeta)
      }
    }
  }
  if (
    isClaudeAISubscriber() ||
    (isFirstPartyBetaProvider() && !getAnthropicApiKey() && shouldUseWIFAuth())
  ) {
    betaHeaders.push(oauthAuthBeta)
  }
  if (has1mContext(model)) {
    betaHeaders.push(longContextBeta)
  }
  if (
    !isEnvTruthy(process.env.DISABLE_INTERLEAVED_THINKING) &&
    modelSupportsISP(model)
  ) {
    betaHeaders.push(interleavedThinkingBeta)
  }

  // Skip the API-side Haiku thinking summarizer — the summary is only used
  // for ctrl+o display, which interactive users rarely open. The API returns
  // redacted_thinking blocks instead; AssistantRedactedThinkingMessage already
  // renders those as a stub. SDK / print-mode keep summaries because callers
  // may iterate over thinking content. Users can opt back in via settings.json
  // showThinkingSummaries.
  if (
    includeFirstPartyOnlyBetas &&
    modelSupportsISP(model) &&
    !getIsNonInteractiveSession() &&
    getInitialSettings().showThinkingSummaries !== true
  ) {
    betaHeaders.push(redactThinkingBeta)
  }

  // POC: server-side connector-text summarization (anti-distillation). The
  // API buffers assistant text between tool calls, summarizes it, and returns
  // the summary with a signature so the original can be restored on subsequent
  // turns — same mechanism as thinking blocks. Ant-only while we measure
  // TTFT/TTLT/capacity; betas already flow to tengu_api_success for splitting.
  // Backend independently requires Capability.ANTHROPIC_INTERNAL_RESEARCH.
  //
  // USE_CONNECTOR_TEXT_SUMMARIZATION is tri-state: =1 forces on (opt-in even
  // if GB is off), =0 forces off (opt-out of a GB rollout you were bucketed
  // into), unset defers to GB.
  if (
    summarizeConnectorTextBeta &&
    process.env.USER_TYPE === 'ant' &&
    includeFirstPartyOnlyBetas &&
    !isEnvDefinedFalsy(process.env.USE_CONNECTOR_TEXT_SUMMARIZATION) &&
    (isEnvTruthy(process.env.USE_CONNECTOR_TEXT_SUMMARIZATION) ||
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_slate_prism', false))
  ) {
    betaHeaders.push(summarizeConnectorTextBeta)
  }

  // Add context management beta for tool clearing (ant opt-in) or thinking preservation
  const antOptedIntoToolClearing =
    isEnvTruthy(process.env.USE_API_CONTEXT_MANAGEMENT) &&
    process.env.USER_TYPE === 'ant'

  const thinkingPreservationEnabled = modelSupportsContextManagement(model)

  if (
    isFirstPartyFeatureProvider(getAPIProviderForModel(model)) &&
    !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS) &&
    (antOptedIntoToolClearing || thinkingPreservationEnabled)
  ) {
    betaHeaders.push(contextManagementBeta)
  }
  // Add strict tool use beta if experiment is enabled.
  // Gate on includeFirstPartyOnlyBetas: CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
  // already strips schema.strict from tool bodies at api.ts's choke point, but
  // this header was escaping that kill switch. Proxy gateways that look like
  // firstParty but forward to Vertex reject this header with 400.
  // github.com/deshaw/anthropic-issues/issues/5
  const strictToolsEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_tool_pear',
    false,
  )
  if (
    isFirstPartyFeatureProvider(getAPIProviderForModel(model)) &&
    !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS) &&
    modelSupportsStructuredOutputs(model) &&
    strictToolsEnabled
  ) {
    betaHeaders.push(structuredOutputsBeta)
  }
  // Add web search beta for Vertex Claude 4.0+ models only
  if (provider === 'vertex' && vertexModelSupportsWebSearch(model)) {
    betaHeaders.push(webSearchBeta)
  }
  // Foundry only ships models that already support Web Search
  if (provider === 'foundry') {
    betaHeaders.push(webSearchBeta)
  }

  // Always send the beta header for 1P. The header is a no-op without a scope field.
  if (includeFirstPartyOnlyBetas) {
    betaHeaders.push(promptCachingScopeBeta)
  }
  if (midConversationSystemBeta && isMidConversationSystemEnabled(model)) {
    betaHeaders.push(midConversationSystemBeta)
  }

  // If ANTHROPIC_BETAS is set, split it by commas and add to betaHeaders.
  // This is an explicit user opt-in, so honor it regardless of model.
  if (process.env.ANTHROPIC_BETAS) {
    betaHeaders.push(
      ...process.env.ANTHROPIC_BETAS.split(',')
        .map(_ => _.trim())
        .filter(Boolean)
        .map(toBetaHeader),
    )
  }
  return betaHeaders
})

export const getModelBetas = memoize((model: string): BetaHeader[] => {
  const modelBetas = getAllModelBetas(model)
  if (getAPIProviderForModel(model) === 'bedrock') {
    return modelBetas.filter(b => !BEDROCK_EXTRA_PARAMS_HEADERS.has(b))
  }
  return modelBetas
})

export const getBedrockExtraBodyParamsBetas = memoize(
  (model: string): BetaHeader[] => {
    const modelBetas = getAllModelBetas(model)
    return modelBetas.filter(b => BEDROCK_EXTRA_PARAMS_HEADERS.has(b))
  },
)

/**
 * Merge SDK-provided betas with auto-detected model betas.
 * SDK betas are read from global state (set via setSdkBetas in main.tsx).
 * The betas are pre-filtered by filterAllowedSdkBetas which handles
 * subscriber checks and allowlist validation with warnings.
 *
 * @param options.isAgenticQuery - When true, ensures the beta headers needed
 *   for agentic queries are present. For non-Haiku models these are already
 *   included by getAllModelBetas(); for Haiku they're excluded since
 *   non-agentic calls (compaction, classifiers, token estimation) don't need them.
 */
export function getMergedBetas(
  model: string,
  options?: { isAgenticQuery?: boolean },
): BetaHeader[] {
  const baseBetas = [...getModelBetas(model)]

  // Agentic queries always need claude-code and cli-internal beta headers.
  // For non-Haiku models these are already in baseBetas; for Haiku they're
  // excluded by getAllModelBetas() since non-agentic Haiku calls don't need them.
  if (options?.isAgenticQuery) {
    if (!baseBetas.includes(claudeCodeBeta)) {
      baseBetas.push(claudeCodeBeta)
    }
    if (
      process.env.USER_TYPE === 'ant' &&
      process.env.CLAUDE_CODE_ENTRYPOINT === 'cli' &&
      cliInternalBeta &&
      !baseBetas.includes(cliInternalBeta)
    ) {
      baseBetas.push(cliInternalBeta)
    }
  }

  const sdkBetas = getSdkBetas()

  if (!sdkBetas || sdkBetas.length === 0) {
    return baseBetas
  }

  // Without first-party-only betas (3P providers or
  // CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS), only SDK betas on the third-party
  // allowlist are kept
  let allowedSdkBetas = sdkBetas.map(toBetaHeader)
  if (!shouldIncludeFirstPartyOnlyBetas()) {
    allowedSdkBetas = allowedSdkBetas.filter(beta => {
      if (THIRD_PARTY_BETA_ALLOWLIST.has(beta)) return true
      logForDebugging(`SDK beta '${beta.header}' dropped on 3P`, {
        level: 'debug',
      })
      return false
    })
  }

  // Merge SDK betas without duplicates (already filtered by filterAllowedSdkBetas)
  return [...baseBetas, ...allowedSdkBetas.filter(b => !baseBetas.includes(b))]
}

export function clearBetasCaches(): void {
  getAllModelBetas.cache?.clear?.()
  getModelBetas.cache?.clear?.()
  getBedrockExtraBodyParamsBetas.cache?.clear?.()
  isMidConversationSystemEnabled.cache?.clear?.()
}

// Betas that stay on a request to other providers (filterBetasForProvider), and
// the SDK betas kept when first-party-only betas are not included
// (getMergedBetas)
const THIRD_PARTY_BETA_ALLOWLIST = new Set<BetaHeader>([
  claudeCodeBeta,
  interleavedThinkingBeta,
  longContextBeta,
  contextManagementBeta,
  structuredOutputsBeta,
  webSearchBeta,
  effortBeta,
  toolSearchBeta3P,
])

export function filterBetasForProvider(betas: BetaHeader[]): BetaHeader[] {
  if (isFirstPartyBetaProvider()) return betas
  return betas.filter(beta => THIRD_PARTY_BETA_ALLOWLIST.has(beta))
}
