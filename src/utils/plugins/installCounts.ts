/**
 * Plugin install counts data layer
 *
 * This module fetches and caches the official plugin catalog, which carries
 * the per-plugin install counts. The cache is refreshed if older than 24
 * hours.
 *
 * Cache location: ~/.claude/plugins/plugin-catalog-cache.json
 */

import { readFile, unlink } from 'fs/promises'
import { join } from 'path'
import { z } from 'zod/v4'
import { externalHttp } from '../../services/http/externalHttp.js'
import { atomicWriteFile } from '../atomicWrite.js'
import { logForDebugging } from '../debug.js'
import { errorMessage, isENOENT } from '../errors.js'
import { getFsImplementation } from '../fsOperations.js'
import { lazySchema } from '../lazySchema.js'
import { jsonParse, jsonStringify } from '../slowOperations.js'
import { classifyFetchError, logPluginFetch } from './fetchTelemetry.js'
import { getPluginsDirectory } from './pluginDirectories.js'

const INSTALL_COUNTS_CACHE_VERSION = 1
const PLUGIN_CATALOG_CACHE_FILENAME = 'plugin-catalog-cache.json'
const PLUGIN_CATALOG_URL =
  'https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/plugin-stats/plugin-details.json'
const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours in milliseconds

// Token or character counts: carried every turn / added when invoked
const CountsSchema = lazySchema(() =>
  z.object({
    always_on: z.number(),
    on_invoke: z.number(),
  }),
)

const PluginComponentSchema = lazySchema(() =>
  z
    .object({
      name: z.string(),
      chars: CountsSchema().optional(),
    })
    .loose(),
)

const PluginCatalogEntrySchema = lazySchema(() =>
  z
    .object({
      plugin: z.string(), // "pluginName@marketplace"
      tokens: z.record(z.string(), CountsSchema()),
      components: z
        .object({
          commands: z.array(PluginComponentSchema()),
          agents: z.array(PluginComponentSchema()),
          skills: z.array(PluginComponentSchema()),
          hooks: z.array(z.string()).optional(),
          mcpServers: z.array(z.string()).optional(),
          lspServers: z.array(z.string()).optional(),
        })
        .loose(),
      unique_installs: z.number().optional(),
      last_updated: z.string().optional(),
      marketplace_entry: z.record(z.string(), z.unknown()),
    })
    .loose(),
)

const PluginCatalogSchema = lazySchema(() =>
  z
    .object({
      generated_at: z.string(),
      installs_generated_at: z.string().optional(),
      marketplace_sha: z.string(),
      models: z.array(z.string()),
      plugins: z.record(z.string(), PluginCatalogEntrySchema()),
    })
    .loose(),
)

const PluginCatalogCacheSchema = lazySchema(() =>
  z.object({
    version: z.number(),
    fetchedAt: z.string(), // ISO timestamp
    catalog: PluginCatalogSchema(),
  }),
)

export type PluginCatalog = z.infer<ReturnType<typeof PluginCatalogSchema>>

type PluginCatalogCache = z.infer<
  ReturnType<typeof PluginCatalogCacheSchema>
>

/**
 * Get the path to the plugin catalog cache file
 */
function getInstallCountsCachePath(): string {
  return join(getPluginsDirectory(), PLUGIN_CATALOG_CACHE_FILENAME)
}

/**
 * Load the plugin catalog cache from disk.
 * Returns null if the file doesn't exist, is invalid, or is stale (>24h old).
 */
async function loadPluginCatalogCache(): Promise<PluginCatalogCache | null> {
  try {
    const content = await readFile(getInstallCountsCachePath(), {
      encoding: 'utf-8',
    })
    const parsed = PluginCatalogCacheSchema().safeParse(jsonParse(content))
    if (!parsed.success) {
      logForDebugging('Plugin catalog cache has invalid structure')
      return null
    }
    const cache = parsed.data
    if (cache.version !== INSTALL_COUNTS_CACHE_VERSION) {
      logForDebugging(
        `Plugin catalog cache version mismatch (got ${cache.version}, expected ${INSTALL_COUNTS_CACHE_VERSION})`,
      )
      return null
    }
    const fetchedAt = new Date(cache.fetchedAt).getTime()
    if (Number.isNaN(fetchedAt) || Date.now() - fetchedAt > CACHE_TTL_MS) {
      logForDebugging('Plugin catalog cache is stale (>24 h old)')
      return null
    }
    return cache
  } catch (error) {
    if (!isENOENT(error)) {
      logForDebugging(
        `Failed to load plugin catalog cache: ${errorMessage(error)}`,
      )
    }
    return null
  }
}

/**
 * Save the plugin catalog cache to disk atomically, and remove the install
 * counts cache it replaces.
 */
async function savePluginCatalogCache(
  cache: PluginCatalogCache,
): Promise<void> {
  try {
    await getFsImplementation().mkdir(getPluginsDirectory())
    await atomicWriteFile(
      getInstallCountsCachePath(),
      jsonStringify(cache),
      0o600,
    )
    await unlink(
      join(getPluginsDirectory(), 'install-counts-cache.json'),
    ).catch(() => {})
  } catch (error) {
    logForDebugging(
      `Failed to save plugin catalog cache: ${errorMessage(error)}`,
      { level: 'error' },
    )
  }
}

/**
 * Fetch the plugin catalog
 */
async function fetchPluginCatalog(): Promise<PluginCatalog> {
  logForDebugging(`Fetching plugin catalog from ${PLUGIN_CATALOG_URL}`)

  const started = performance.now()
  try {
    const response = await externalHttp.get(PLUGIN_CATALOG_URL, {
      timeout: 10000,
      maxContentLength: 5 * 1024 * 1024,
    })

    const parsed = PluginCatalogSchema().safeParse(response.data)
    if (!parsed.success) {
      throw new Error('Invalid response format from plugin catalog')
    }

    logPluginFetch(
      'plugin_catalog',
      PLUGIN_CATALOG_URL,
      'success',
      performance.now() - started,
    )
    return parsed.data
  } catch (error) {
    logPluginFetch(
      'plugin_catalog',
      PLUGIN_CATALOG_URL,
      'failure',
      performance.now() - started,
      classifyFetchError(error),
    )
    throw error
  }
}

// The catalog of this process; a failed fetch clears it
let catalogPromise: Promise<PluginCatalog | null> | undefined

/**
 * Get the plugin catalog.
 * Uses cached data if available and less than 24 hours old. A catalog read
 * once is kept for the rest of the process.
 * Returns null on errors.
 */
export function getInstallCounts(): Promise<PluginCatalog | null> {
  catalogPromise ??= (async () => {
    // Try to load from cache first
    const cache = await loadPluginCatalogCache()
    if (cache) {
      logPluginFetch('plugin_catalog', PLUGIN_CATALOG_URL, 'cache_hit', 0)
      return cache.catalog
    }

    // Cache miss or stale
    try {
      const catalog = await fetchPluginCatalog()
      await savePluginCatalogCache({
        version: INSTALL_COUNTS_CACHE_VERSION,
        fetchedAt: new Date().toISOString(),
        catalog,
      })
      return catalog
    } catch (error) {
      logForDebugging(
        `Failed to fetch plugin catalog: ${errorMessage(error)}`,
        { level: 'error' },
      )
      catalogPromise = undefined
      return null
    }
  })()
  return catalogPromise
}

/**
 * Install count per plugin ID (name@marketplace), for the catalog entries that
 * have one. Returns null without a catalog, so UI can hide counts rather than
 * show misleading zeros.
 */
export async function getUniqueInstallCounts(): Promise<Map<
  string,
  number
> | null> {
  const catalog = await getInstallCounts()
  if (!catalog) return null
  const counts = new Map<string, number>()
  for (const [pluginId, entry] of Object.entries(catalog.plugins)) {
    if (typeof entry.unique_installs === 'number') {
      counts.set(pluginId, entry.unique_installs)
    }
  }
  return counts
}

export async function getPluginCatalogEntry(pluginId: string) {
  return (await getInstallCounts())?.plugins[pluginId]
}

export type PluginContextCost = {
  alwaysOn: number
  onInvoke: number
  isEstimate: boolean
}

/**
 * The context a plugin costs with `model`: the token counts of the catalog
 * entry, or else an estimate from the character counts of its commands, agents
 * and skills. Null when the catalog has no entry for the plugin.
 */
export async function getPluginContextCost(
  pluginId: string,
  model: string,
): Promise<PluginContextCost | null> {
  const entry = await getPluginCatalogEntry(pluginId)
  if (!entry) return null
  const tokens = entry.tokens[model]
  if (tokens) {
    return {
      alwaysOn: tokens.always_on,
      onInvoke: tokens.on_invoke,
      isEstimate: false,
    }
  }
  const components = [
    ...entry.components.commands,
    ...entry.components.agents,
    ...entry.components.skills,
  ]
  let alwaysOnChars = 0
  let onInvokeChars = 0
  for (const component of components) {
    alwaysOnChars += component.chars?.always_on ?? 0
    onInvokeChars += component.chars?.on_invoke ?? 0
  }
  return {
    alwaysOn: Math.round(alwaysOnChars / CHARS_PER_TOKEN),
    onInvoke: Math.round(onInvokeChars / CHARS_PER_TOKEN),
    isEstimate: true,
  }
}

/**
 * Format an install count for display.
 *
 * @param count - The raw install count
 * @returns Formatted string:
 *   - <1000: raw number (e.g., "42")
 *   - >=1000: K suffix with 1 decimal (e.g., "1.2K", "36.2K")
 *   - >=1000000: M suffix with 1 decimal (e.g., "1.2M")
 */
export function formatInstallCount(count: number): string {
  if (count < 1000) {
    return String(count)
  }

  if (count < 1000000) {
    // Use toFixed(1) but remove trailing .0
    const formatted = (count / 1000).toFixed(1)
    return formatted.endsWith('.0')
      ? `${formatted.slice(0, -2)}K`
      : `${formatted}K`
  }

  const formatted = (count / 1000000).toFixed(1)
  return formatted.endsWith('.0')
    ? `${formatted.slice(0, -2)}M`
    : `${formatted}M`
}

/** Per-turn tokens from which the plugin details view highlights the cost. */
export const HIGH_ALWAYS_ON_TOKENS = 2000
const CHARS_PER_TOKEN = 3
