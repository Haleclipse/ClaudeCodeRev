import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { refreshAndGetAwsCredentials } from '../auth.js'
import { logForDebugging } from '../debug.js'
import { getAWSRegion, isEnvTruthy } from '../envUtils.js'
import {
  findFirstMatch,
  getBedrockInferenceProfiles,
  getInferenceProfilePrefix,
} from './bedrock.js'
import { ALL_MODEL_CONFIGS, type ModelKey } from './configs.js'
import {
  DEFAULT_3P_HAIKU_KEY,
  DEFAULT_3P_OPUS_KEY,
  DEFAULT_3P_SONNET_KEY,
  firstPartyNameToCanonical,
  getMarketingNameForModel,
} from './model.js'
import { getAPIProvider } from './providers.js'

export type BedrockModelTier = 'sonnet' | 'opus' | 'haiku'

export type BedrockModelUpgrade = {
  tier: BedrockModelTier
  envVar: string
  fromKey: ModelKey
  fromMarketingName: string
  toKey: ModelKey
  toMarketingName: string
  toBedrockId: string
}

export type BedrockDefaultFallback = {
  tier: BedrockModelTier
  envVar: string
  defaultKey: ModelKey
  defaultName: string
  fallbackKey: ModelKey
  fallbackName: string
  fallbackBedrockId: string
}

const MODEL_KEYS = Object.keys(ALL_MODEL_CONFIGS) as ModelKey[]

const TIERS: Record<
  BedrockModelTier,
  { envVarPriority: string[]; defaultKey: ModelKey }
> = {
  sonnet: {
    envVarPriority: ['ANTHROPIC_DEFAULT_SONNET_MODEL'],
    defaultKey: DEFAULT_3P_SONNET_KEY,
  },
  opus: {
    envVarPriority: ['ANTHROPIC_DEFAULT_OPUS_MODEL'],
    defaultKey: DEFAULT_3P_OPUS_KEY,
  },
  haiku: {
    envVarPriority: [
      'ANTHROPIC_SMALL_FAST_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    ],
    defaultKey: DEFAULT_3P_HAIKU_KEY,
  },
}

function tierOfModelKey(key: ModelKey): BedrockModelTier | undefined {
  if (key.startsWith('sonnet')) return 'sonnet'
  if (key.startsWith('opus')) return 'opus'
  if (key.startsWith('haiku')) return 'haiku'
  return
}

function modelKeyForId(modelId: string): ModelKey | undefined {
  const canonical = firstPartyNameToCanonical(modelId)
  for (const key of MODEL_KEYS) {
    if (
      firstPartyNameToCanonical(ALL_MODEL_CONFIGS[key].firstParty) === canonical
    )
      return key
  }
  return
}

export function upgradeKey(upgrade: BedrockModelUpgrade): string {
  return `${upgrade.fromKey}-to-${upgrade.toKey}`
}

/**
 * Tiers pinned by env var to a model older than the default, whose default
 * model is in the account's inference profiles and answers a probe request.
 */
export async function findBedrockUpgradeCandidates(): Promise<
  BedrockModelUpgrade[]
> {
  if (getAPIProvider() !== 'bedrock') return []
  if (isEnvTruthy(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)) return []

  const pinned: {
    tier: BedrockModelTier
    envVar: string
    pinnedRaw: string
    pinnedKey: ModelKey
    defaultKey: ModelKey
  }[] = []
  for (const tier of Object.keys(TIERS) as BedrockModelTier[]) {
    const config = TIERS[tier]
    let envVar: string | undefined
    let pinnedRaw: string | undefined
    let pinnedKey: ModelKey | undefined
    for (const name of config.envVarPriority) {
      const value = process.env[name]
      if (!value) continue
      if (value.includes('application-inference-profile')) continue
      const key = modelKeyForId(value)
      if (!key || tierOfModelKey(key) !== tier || key === config.defaultKey)
        continue
      envVar = name
      pinnedRaw = value
      pinnedKey = key
      break
    }
    if (!envVar || !pinnedRaw || !pinnedKey) continue
    const defaultKey = config.defaultKey
    const pinnedIndex = MODEL_KEYS.indexOf(pinnedKey)
    const defaultIndex = MODEL_KEYS.indexOf(defaultKey)
    if (pinnedIndex >= defaultIndex) continue
    pinned.push({ tier, envVar, pinnedRaw, pinnedKey, defaultKey })
  }
  if (pinned.length === 0) return []

  let profiles: string[]
  try {
    profiles = await getBedrockInferenceProfiles()
  } catch {
    return []
  }

  const prefix = getInferenceProfilePrefix(getAWSRegion())
  const candidates: BedrockModelUpgrade[] = []
  for (const entry of pinned) {
    const defaultModelId = ALL_MODEL_CONFIGS[entry.defaultKey].firstParty
    const toBedrockId = findFirstMatch(profiles, defaultModelId, prefix)
    if (!toBedrockId) continue
    const fromMarketingName = getMarketingNameForModel(
      ALL_MODEL_CONFIGS[entry.pinnedKey].firstParty,
    )
    const toMarketingName = getMarketingNameForModel(
      ALL_MODEL_CONFIGS[entry.defaultKey].firstParty,
    )
    if (!fromMarketingName || !toMarketingName) continue
    candidates.push({
      tier: entry.tier,
      envVar: entry.envVar,
      fromKey: entry.pinnedKey,
      fromMarketingName,
      toKey: entry.defaultKey,
      toMarketingName,
      toBedrockId,
    })
  }

  logEvent('tengu_bedrock_upgrade_check', {
    stale_tiers: String(
      candidates.length,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  const results = await Promise.all(
    candidates.map(async candidate => {
      const accessible = await probeBedrockModel(
        candidate.toBedrockId,
        candidate.tier,
      )
      logEvent('tengu_bedrock_probe_result', {
        tier: candidate.tier as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        model_id:
          candidate.toBedrockId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        accessible: String(
          accessible,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return accessible ? candidate : null
    }),
  )
  const upgrades = results.filter(candidate => candidate !== null)
  logForDebugging(
    `[bedrock-upgrade] tiersWithPin=${pinned.length} candidates=${upgrades.length}`,
  )
  return upgrades
}

/**
 * Unpinned tiers whose default model does not answer a probe while the
 * previous model of the same tier does.
 */
export async function checkBedrockDefaultAvailability(): Promise<
  BedrockDefaultFallback[]
> {
  if (getAPIProvider() !== 'bedrock') return []
  if (isEnvTruthy(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)) return []

  const unpinned: {
    tier: BedrockModelTier
    envVar: string
    defaultKey: ModelKey
  }[] = []
  for (const tier of Object.keys(TIERS) as BedrockModelTier[]) {
    const config = TIERS[tier]
    const pinned = config.envVarPriority.some(name => {
      const value = process.env[name]
      if (!value) return false
      const key = modelKeyForId(value)
      if (!key) return true
      return tierOfModelKey(key) === tier
    })
    if (pinned) continue
    unpinned.push({
      tier,
      envVar: config.envVarPriority.at(-1)!,
      defaultKey: config.defaultKey,
    })
  }
  if (unpinned.length === 0) return []

  logEvent('tengu_bedrock_default_check', {
    unpinned_tiers: String(
      unpinned.length,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  let profiles: string[] | null = null
  try {
    profiles = await getBedrockInferenceProfiles()
  } catch {
    return []
  }

  const prefix = getInferenceProfilePrefix(getAWSRegion())
  const results = await Promise.all(
    unpinned.map(async entry => {
      const defaultConfig = ALL_MODEL_CONFIGS[entry.defaultKey]
      const defaultBedrockId = findFirstMatch(
        profiles!,
        defaultConfig.firstParty,
        prefix,
      )
      if (!defaultBedrockId) return null
      const accessible = await probeBedrockModel(defaultBedrockId, entry.tier)
      logEvent('tengu_bedrock_probe_result', {
        tier: entry.tier as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        model_id:
          defaultBedrockId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        accessible: String(
          accessible,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      if (accessible) return null
      const fallbackKey = previousModelKeyInTier(entry.defaultKey, entry.tier)
      if (!fallbackKey) return null
      const fallbackConfig = ALL_MODEL_CONFIGS[fallbackKey]
      const fallbackBedrockId = findFirstMatch(
        profiles!,
        fallbackConfig.firstParty,
        prefix,
      )
      if (!fallbackBedrockId) return null
      const fallbackAccessible = await probeBedrockModel(
        fallbackBedrockId,
        entry.tier,
      )
      if (!fallbackAccessible) return null
      const defaultName = getMarketingNameForModel(defaultConfig.firstParty)
      const fallbackName = getMarketingNameForModel(fallbackConfig.firstParty)
      if (!defaultName || !fallbackName) return null
      return {
        tier: entry.tier,
        envVar: entry.envVar,
        defaultKey: entry.defaultKey,
        defaultName,
        fallbackKey,
        fallbackName,
        fallbackBedrockId,
      }
    }),
  )
  const fallbacks: BedrockDefaultFallback[] = []
  for (const result of results) {
    if (result !== null) fallbacks.push(result)
  }
  logForDebugging(
    `[bedrock-fallback] unpinnedTiers=${unpinned.length} fallbacks=${fallbacks.length}`,
  )
  return fallbacks
}

function previousModelKeyInTier(
  key: ModelKey,
  tier: BedrockModelTier,
): ModelKey | undefined {
  const index = MODEL_KEYS.indexOf(key)
  for (let i = index - 1; i >= 0; i--) {
    const candidate = MODEL_KEYS[i]!
    if (tierOfModelKey(candidate) === tier) return candidate
  }
  return
}

/**
 * One-token request against a Bedrock model id (8s timeout, no retries).
 * A 429 counts as accessible.
 */
export async function probeBedrockModel(
  modelId: string,
  tier: BedrockModelTier,
): Promise<boolean> {
  try {
    const [{ AnthropicBedrock }, { getProxyFetchOptions }] = await Promise.all(
      [import('@anthropic-ai/bedrock-sdk'), import('../proxy.js')],
    )
    const awsRegion =
      tier === 'haiku' && process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION
        ? process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION
        : getAWSRegion()
    const options = {
      awsRegion,
      maxRetries: 0,
      timeout: 8000,
      fetchOptions: getProxyFetchOptions({
        url:
          process.env.ANTHROPIC_BEDROCK_BASE_URL ||
          `https://bedrock-runtime.${awsRegion}.amazonaws.com`,
      }),
    }
    let client: InstanceType<typeof AnthropicBedrock>
    if (process.env.AWS_BEARER_TOKEN_BEDROCK) {
      client = new AnthropicBedrock({
        ...options,
        apiKey: process.env.AWS_BEARER_TOKEN_BEDROCK,
      })
    } else {
      const skipAuth = isEnvTruthy(process.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH)
      const credentials = skipAuth ? null : await refreshAndGetAwsCredentials()
      client = credentials
        ? new AnthropicBedrock({
            ...options,
            awsAccessKey: credentials.accessKeyId,
            awsSecretKey: credentials.secretAccessKey,
            awsSessionToken: credentials.sessionToken,
          })
        : new AnthropicBedrock({
            ...options,
            ...(skipAuth && { skipAuth: true }),
          })
    }
    await client.messages.create({
      model: modelId,
      max_tokens: 1,
      messages: [{ role: 'user', content: '.' }],
    })
    return true
  } catch (error) {
    if ((error as { status?: number } | undefined)?.status === 429) return true
    return false
  }
}
