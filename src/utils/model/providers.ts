// Side-effect import; no visible usage.
import '../../bootstrap/state.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../services/analytics/index.js'
import { isEnvTruthy } from '../envUtils.js'
import { getModelConfigForId } from './configs.js'

export type APIProvider =
  | 'firstParty'
  | 'bedrock'
  | 'vertex'
  | 'foundry'
  | 'anthropicAws'
  | 'mantle'
  | 'gateway'

/** Names of the third-party providers, shown on the welcome banner and in /status. */
export const API_PROVIDER_DISPLAY_NAMES: Record<
  Exclude<APIProvider, 'firstParty'>,
  string
> = {
  bedrock: 'Amazon Bedrock',
  vertex: 'Google Vertex AI',
  foundry: 'Microsoft Foundry',
  anthropicAws: 'Claude Platform on AWS',
  mantle: 'Amazon Bedrock (Mantle)',
  gateway: 'Cloud gateway',
}

export function getAPIProvider(): APIProvider {
  return isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK)
    ? 'bedrock'
    : isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY)
      ? 'foundry'
      : isEnvTruthy(process.env.CLAUDE_CODE_USE_ANTHROPIC_AWS)
        ? 'anthropicAws'
        : isEnvTruthy(process.env.CLAUDE_CODE_USE_MANTLE)
          ? 'mantle'
          : isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX)
            ? 'vertex'
            : 'firstParty'
}

export function getAPIProviderForStatsig(): AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  return getAPIProvider() as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
}

export function isFirstPartyProvider(): boolean {
  return getAPIProvider() === 'firstParty'
}

/**
 * Mantle reached through Bedrock: with CLAUDE_CODE_USE_BEDROCK and
 * CLAUDE_CODE_USE_MANTLE both set, Bedrock is the primary provider and
 * Mantle serves the models routed to it by getAPIProviderForModel.
 */
export function getSecondaryAPIProvider(): APIProvider | null {
  if (
    getAPIProvider() === 'bedrock' &&
    isEnvTruthy(process.env.CLAUDE_CODE_USE_MANTLE)
  )
    return 'mantle'
  return null
}

/** Mantle model ids: `anthropic.` prefix without a Bedrock `-vN` version suffix. */
export function isMantleModelId(model: string): boolean {
  return model.startsWith('anthropic.') && !/-v\d+(:\d+)?$/.test(model)
}

/**
 * Provider that serves `model`. Without a model, or without a secondary
 * provider, this is getAPIProvider(). With one, Mantle-form ids and models
 * that only have an id for the secondary provider go to it.
 */
export function getAPIProviderForModel(model?: string): APIProvider {
  if (model) {
    const secondary = getSecondaryAPIProvider()
    if (secondary) {
      if (secondary === 'mantle' && isMantleModelId(model)) return secondary
      const primary = getAPIProvider()
      const config = getModelConfigForId(model)
      if (config && config[primary] === null && config[secondary] !== null)
        return secondary
    }
  }
  return getAPIProvider()
}

/**
 * Providers that speak the Anthropic API directly: the first-party API,
 * Claude Platform on AWS and a Cloud gateway. Model ids, betas and capability
 * checks treat them alike; auth, billing and login still differ (see
 * isUsing3PServices).
 */
export function isFirstPartyLikeProvider(
  provider: APIProvider = getAPIProvider(),
): boolean {
  return (
    provider === 'firstParty' ||
    provider === 'anthropicAws' ||
    provider === 'gateway'
  )
}

/**
 * Providers that support the first-party API feature set (context
 * management, structured outputs, thinking, effort …): the first-party API,
 * Claude Platform on AWS, Foundry, Mantle and a Cloud gateway.
 */
export function isFirstPartyFeatureProvider(
  provider: APIProvider = getAPIProvider(),
): boolean {
  return (
    provider === 'firstParty' ||
    provider === 'anthropicAws' ||
    provider === 'foundry' ||
    provider === 'mantle' ||
    provider === 'gateway'
  )
}

/**
 * Check if ANTHROPIC_BASE_URL is a first-party Anthropic API URL.
 * Returns true if not set (default API) or points to api.anthropic.com
 * (or api-staging.anthropic.com for ant users).
 */
export function isFirstPartyAnthropicBaseUrl(): boolean {
  const baseUrl = process.env.ANTHROPIC_BASE_URL
  if (!baseUrl) {
    return true
  }
  try {
    const host = new URL(baseUrl).host
    const allowedHosts = ['api.anthropic.com']
    if (process.env.USER_TYPE === 'ant') {
      allowedHosts.push('api-staging.anthropic.com')
    }
    return allowedHosts.includes(host)
  } catch {
    return false
  }
}
