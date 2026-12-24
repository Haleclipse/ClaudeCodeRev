import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { refreshGcpCredentialsIfNeeded } from '../auth.js'
import { logForDebugging } from '../debug.js'
import {
  getDefaultVertexBaseUrl,
  getVertexRegionForModel,
  isEnvTruthy,
} from '../envUtils.js'
import { ALL_MODEL_CONFIGS, type ModelKey } from './configs.js'
import {
  DEFAULT_3P_HAIKU_KEY,
  DEFAULT_3P_OPUS_KEY,
  DEFAULT_3P_SONNET_KEY,
  firstPartyNameToCanonical,
  getMarketingNameForModel,
} from './model.js'
import { getAPIProvider } from './providers.js'
import { buildVertexGoogleAuth } from './vertexAuth.js'

export type VertexModelTier = 'sonnet' | 'opus' | 'haiku'

export type VertexModelUpgrade = {
  tier: VertexModelTier
  envVar: string
  fromKey: ModelKey
  fromMarketingName: string
  toKey: ModelKey
  toMarketingName: string
  toVertexId: string
}

export type VertexDefaultFallback = {
  tier: VertexModelTier
  envVar: string
  defaultKey: ModelKey
  defaultName: string
  fallbackKey: ModelKey
  fallbackName: string
  fallbackVertexId: string
}

const MODEL_KEYS = Object.keys(ALL_MODEL_CONFIGS) as ModelKey[]

const TIERS: Record<
  VertexModelTier,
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

function tierOfModelKey(key: ModelKey): VertexModelTier | undefined {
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

export function vertexUpgradeKey(upgrade: VertexModelUpgrade): string {
  return `${upgrade.fromKey}-to-${upgrade.toKey}`
}

/**
 * Tiers pinned by env var to a model older than the default, whose default
 * model answers a probe request on Vertex.
 */
export async function findVertexUpgradeCandidates(): Promise<
  VertexModelUpgrade[]
> {
  if (getAPIProvider() !== 'vertex') return []
  if (isEnvTruthy(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)) return []

  const pinned: {
    tier: VertexModelTier
    envVar: string
    pinnedKey: ModelKey
    defaultKey: ModelKey
  }[] = []
  for (const tier of Object.keys(TIERS) as VertexModelTier[]) {
    const config = TIERS[tier]
    let envVar: string | undefined
    let pinnedKey: ModelKey | undefined
    for (const name of config.envVarPriority) {
      const value = process.env[name]
      if (!value) continue
      const key = modelKeyForId(value)
      if (!key || tierOfModelKey(key) !== tier || key === config.defaultKey)
        continue
      envVar = name
      pinnedKey = key
      break
    }
    if (!envVar || !pinnedKey) continue
    const defaultKey = config.defaultKey
    const pinnedIndex = MODEL_KEYS.indexOf(pinnedKey)
    const defaultIndex = MODEL_KEYS.indexOf(defaultKey)
    if (pinnedIndex >= defaultIndex) continue
    pinned.push({ tier, envVar, pinnedKey, defaultKey })
  }
  if (pinned.length === 0) return []

  logEvent('tengu_vertex_upgrade_check', {
    stale_tiers: String(
      pinned.length,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  const results = await Promise.all(
    pinned.map(async entry => {
      const toVertexId = ALL_MODEL_CONFIGS[entry.defaultKey].vertex
      const accessible = await probeVertexModel(toVertexId)
      logEvent('tengu_vertex_probe_result', {
        tier: entry.tier as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        model_id:
          toVertexId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        accessible: String(
          accessible,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      if (!accessible) return null
      const fromMarketingName = getMarketingNameForModel(
        ALL_MODEL_CONFIGS[entry.pinnedKey].firstParty,
      )
      const toMarketingName = getMarketingNameForModel(
        ALL_MODEL_CONFIGS[entry.defaultKey].firstParty,
      )
      if (!fromMarketingName || !toMarketingName) return null
      return {
        tier: entry.tier,
        envVar: entry.envVar,
        fromKey: entry.pinnedKey,
        fromMarketingName,
        toKey: entry.defaultKey,
        toMarketingName,
        toVertexId,
      }
    }),
  )
  const upgrades = results.filter(candidate => candidate !== null)
  logForDebugging(
    `[vertex-upgrade] tiersWithPin=${pinned.length} candidates=${upgrades.length}`,
  )
  return upgrades
}

/**
 * Unpinned tiers whose default model does not answer a probe while the
 * previous model of the same tier does.
 */
export async function checkVertexDefaultAvailability(): Promise<
  VertexDefaultFallback[]
> {
  if (getAPIProvider() !== 'vertex') return []
  if (isEnvTruthy(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)) return []

  const unpinned: {
    tier: VertexModelTier
    envVar: string
    defaultKey: ModelKey
  }[] = []
  for (const tier of Object.keys(TIERS) as VertexModelTier[]) {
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

  logEvent('tengu_vertex_default_check', {
    unpinned_tiers: String(
      unpinned.length,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  const results = await Promise.all(
    unpinned.map(async entry => {
      const defaultConfig = ALL_MODEL_CONFIGS[entry.defaultKey]
      const accessible = await probeVertexModel(defaultConfig.vertex)
      logEvent('tengu_vertex_probe_result', {
        tier: entry.tier as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        model_id:
          defaultConfig.vertex as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        accessible: String(
          accessible,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      if (accessible) return null
      const fallbackKey = previousModelKeyInTier(entry.defaultKey, entry.tier)
      if (!fallbackKey) return null
      const fallbackConfig = ALL_MODEL_CONFIGS[fallbackKey]
      const fallbackAccessible = await probeVertexModel(fallbackConfig.vertex)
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
        fallbackVertexId: fallbackConfig.vertex,
      }
    }),
  )
  const fallbacks: VertexDefaultFallback[] = []
  for (const result of results) {
    if (result !== null) fallbacks.push(result)
  }
  logForDebugging(
    `[vertex-fallback] unpinnedTiers=${unpinned.length} fallbacks=${fallbacks.length}`,
  )
  return fallbacks
}

function previousModelKeyInTier(
  key: ModelKey,
  tier: VertexModelTier,
): ModelKey | undefined {
  const index = MODEL_KEYS.indexOf(key)
  for (let i = index - 1; i >= 0; i--) {
    const candidate = MODEL_KEYS[i]!
    if (tierOfModelKey(candidate) === tier) return candidate
  }
  return
}

/**
 * One-token request against a Vertex model id (8s timeout, no retries).
 * A 429 counts as accessible.
 */
export async function probeVertexModel(modelId: string): Promise<boolean> {
  try {
    const [{ AnthropicVertex }, { getProxyFetchOptions }] = await Promise.all([
      import('@anthropic-ai/vertex-sdk'),
      import('../proxy.js'),
    ])
    if (!isEnvTruthy(process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH)) {
      await refreshGcpCredentialsIfNeeded()
    }
    // Same project ID resolution as the Vertex branch of getAnthropicClient
    const hasProjectEnvVar =
      process.env['GCLOUD_PROJECT'] ||
      process.env['GOOGLE_CLOUD_PROJECT'] ||
      process.env['gcloud_project'] ||
      process.env['google_cloud_project']
    const hasKeyFile =
      process.env['GOOGLE_APPLICATION_CREDENTIALS'] ||
      process.env['google_application_credentials']
    const projectId =
      hasProjectEnvVar || hasKeyFile
        ? undefined
        : process.env.ANTHROPIC_VERTEX_PROJECT_ID
    const googleAuth = await buildVertexGoogleAuth(
      isEnvTruthy(process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH)
        ? { kind: 'skip' }
        : { kind: 'default' },
      projectId,
    )
    const region = getVertexRegionForModel(modelId)
    await new AnthropicVertex({
      region,
      googleAuth,
      maxRetries: 0,
      timeout: 8000,
      fetchOptions: getProxyFetchOptions({
        url:
          process.env.ANTHROPIC_VERTEX_BASE_URL ||
          getDefaultVertexBaseUrl(region),
      }),
    }).messages.create({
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
