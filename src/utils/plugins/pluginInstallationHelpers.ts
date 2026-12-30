/**
 * Shared helper functions for plugin installation
 *
 * This module contains common utilities used across the plugin installation
 * system to reduce code duplication and improve maintainability.
 */

import { randomBytes } from 'crypto'
import { rename, rm } from 'fs/promises'
import { dirname, join, resolve, sep } from 'path'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { isToolDetailsLoggingEnabled } from '../../services/analytics/metadata.js'
import type { PluginDependencyConstraint } from '../../types/plugin.js'
import { getCwd } from '../cwd.js'
import { logForDebugging } from '../debug.js'
import { isFsInaccessible } from '../errors.js'
import { getFsImplementation } from '../fsOperations.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../settings/settings.js'
import { logOTelEvent } from '../telemetry/events.js'
import { buildPluginAttributionFields } from '../telemetry/pluginTelemetry.js'
import { clearAllCaches, markPluginVersionOrphaned } from './cacheUtils.js'
import {
  formatDependencyCountSuffix,
  formatNoMatchingTag,
  formatRangeConflict,
  getEnabledPluginIdsForScope,
  intersectVersionRanges,
  qualifyDependency,
  type ResolutionResult,
  resolveDependencyClosure,
  versionSatisfies,
} from './dependencyResolver.js'
import {
  addInstalledPlugin,
  getGitCommitSha,
  loadInstalledPluginsFromDisk,
  removePluginInstallation,
} from './installedPluginsManager.js'
import { getManagedPluginNames } from './managedPlugins.js'
import {
  getMarketplaceCacheOnly,
  getPluginById,
  loadKnownMarketplacesConfigSafe,
} from './marketplaceManager.js'
import { installPluginDependencies } from './pluginDependencies.js'
import { deletePluginDataDir } from './pluginDirectories.js'
import {
  isOfficialMarketplaceName,
  parsePluginIdentifier,
  scopeToSettingSource,
} from './pluginIdentifier.js'
import {
  cachePlugin,
  getVersionedCachePath,
  getVersionedZipCachePath,
  loadAllPluginsCacheOnly,
} from './pluginLoader.js'
import { deletePluginOptions } from './pluginOptionsStorage.js'
import {
  isPluginBlockedByPolicy,
  isSourceAllowedByPolicy,
} from './pluginPolicy.js'
import {
  calculatePluginVersion,
  getGitUrlForPluginSource,
  resolveVersionRange,
  type ResolvedVersionTag,
} from './pluginVersioning.js'
import {
  isLocalPluginSource,
  type KnownMarketplacesFile,
  type PluginMarketplaceEntry,
  type PluginScope,
  type PluginSource,
} from './schemas.js'
import {
  convertDirectoryToZipInPlace,
  isPluginZipCacheEnabled,
} from './zipCache.js'

/**
 * Plugin installation metadata for installed_plugins.json
 */
export type PluginInstallationInfo = {
  pluginId: string
  installPath: string
  version?: string
}

/**
 * Get current ISO timestamp
 */
export function getCurrentTimestamp(): string {
  return new Date().toISOString()
}

/**
 * Validate that a resolved path stays within a base directory.
 * Prevents path traversal attacks where malicious paths like './../../../etc/passwd'
 * could escape the expected directory.
 *
 * @param basePath - The base directory that the resolved path must stay within
 * @param relativePath - The relative path to validate
 * @returns The validated absolute path
 * @throws Error if the path would escape the base directory
 */
export function validatePathWithinBase(
  basePath: string,
  relativePath: string,
): string {
  const resolvedPath = resolve(basePath, relativePath)
  const normalizedBase = resolve(basePath) + sep

  // Check if the resolved path starts with the base path
  // Adding sep ensures we don't match partial directory names
  // e.g., /foo/bar should not match /foo/barbaz
  if (
    !resolvedPath.startsWith(normalizedBase) &&
    resolvedPath !== resolve(basePath)
  ) {
    throw new Error(
      `Path traversal detected: "${relativePath}" would escape the base directory`,
    )
  }

  return resolvedPath
}

/**
 * Cache a plugin (local or external) and add it to installed_plugins.json
 *
 * This function combines the common pattern of:
 * 1. Caching a plugin to ~/.claude/plugins/cache/
 * 2. Adding it to the installed plugins registry
 *
 * Both local plugins (with string source like "./path") and external plugins
 * (with object source like {source: "github", ...}) are cached to the same
 * location to ensure consistent behavior.
 *
 * @param pluginId - Plugin ID in "plugin@marketplace" format
 * @param entry - Plugin marketplace entry
 * @param scope - Installation scope (user, project, local, or managed). Defaults to 'user'.
 *                'managed' scope is used for plugins installed automatically from managed settings.
 * @param projectPath - Project path (required for project/local scopes)
 * @param localSourcePath - For local plugins, the resolved absolute path to the source directory
 * @param resolved - Git tag a version constraint resolved to (ref / sha are pinned into github, url and git-subdir sources)
 * @param auto - Record the install as pulled in as a dependency
 * @returns The installation path, plus the dependency constraints and dependencies read from the cached plugin's manifest
 */
export async function cacheAndRegisterPlugin(
  pluginId: string,
  entry: PluginMarketplaceEntry,
  scope: PluginScope = 'user',
  projectPath?: string,
  localSourcePath?: string,
  resolved?: ResolvedVersionTag,
  auto?: boolean,
  marketplaceInstallLocation?: string,
): Promise<{
  path: string
  depConstraints?: Map<string, PluginDependencyConstraint>
  dependencies?: string[]
}> {
  // For local plugins, we need the resolved absolute path
  // Cast to PluginSource since cachePlugin handles any string path at runtime
  const localOrEntrySource: PluginSource =
    typeof entry.source === 'string' && localSourcePath
      ? (localSourcePath as PluginSource)
      : entry.source
  const source: PluginSource =
    resolved &&
    typeof localOrEntrySource === 'object' &&
    (localOrEntrySource.source === 'github' ||
      localOrEntrySource.source === 'url' ||
      localOrEntrySource.source === 'git-subdir')
      ? { ...localOrEntrySource, ref: resolved.ref, sha: resolved.sha }
      : localOrEntrySource

  const cacheResult = await cachePlugin(source, {
    manifest: entry as PluginMarketplaceEntry,
    // A plugin from a marketplace directory may link to files elsewhere in it
    containmentRoot:
      typeof entry.source === 'string' && localSourcePath
        ? marketplaceInstallLocation
        : undefined,
  })

  // For local plugins, use the original source path for Git SHA calculation
  // because the cached temp directory doesn't have .git (it's copied from a
  // subdirectory of the marketplace git repo). For external plugins, use the
  // cached path. For git-subdir sources, cachePlugin already captured the SHA
  // before discarding the ephemeral clone (the extracted subdir has no .git).
  const pathForGitSha = localSourcePath || cacheResult.path
  const gitCommitSha =
    resolved?.sha ??
    cacheResult.gitCommitSha ??
    (await getGitCommitSha(pathForGitSha))

  const now = getCurrentTimestamp()
  const calculatedVersion = await calculatePluginVersion(
    pluginId,
    entry.source,
    cacheResult.manifest,
    pathForGitSha,
    entry.version,
    resolved?.sha ?? cacheResult.gitCommitSha,
  )
  const version =
    resolved && (cacheResult.manifest.version || entry.version)
      ? `${calculatedVersion}-${resolved.sha.substring(0, 12)}`
      : calculatedVersion

  // Move the cached plugin to the versioned path: cache/marketplace/plugin/version/
  const versionedPath = getVersionedCachePath(pluginId, version)
  let finalPath = cacheResult.path

  // Only move if the paths are different and plugin was cached to a different location
  if (cacheResult.path !== versionedPath) {
    // Create the versioned directory structure
    await getFsImplementation().mkdir(dirname(versionedPath))

    // Remove existing versioned path if present (force: no-op if missing)
    await rm(versionedPath, { recursive: true, force: true })

    // Check if versionedPath is a subdirectory of cacheResult.path
    // This happens when marketplace name equals plugin name (e.g., "exa-mcp-server@exa-mcp-server")
    // In this case, we can't directly rename because we'd be moving a directory into itself
    const normalizedCachePath = cacheResult.path.endsWith(sep)
      ? cacheResult.path
      : cacheResult.path + sep
    const isSubdirectory = versionedPath.startsWith(normalizedCachePath)

    if (isSubdirectory) {
      // Move to a temp location first, then to final destination
      // We can't directly rename/copy a directory into its own subdirectory
      // Use the parent of cacheResult.path (same filesystem) to avoid EXDEV
      // errors when /tmp is on a different filesystem (e.g., tmpfs)
      const tempPath = join(
        dirname(cacheResult.path),
        `.claude-plugin-temp-${Date.now()}-${randomBytes(4).toString('hex')}`,
      )
      await rename(cacheResult.path, tempPath)
      await getFsImplementation().mkdir(dirname(versionedPath))
      await rename(tempPath, versionedPath)
    } else {
      // Move the cached plugin to the versioned location
      await rename(cacheResult.path, versionedPath)
    }
    finalPath = versionedPath
  }

  // Install npm dependencies (failures are logged, not thrown)
  const depsResult = await installPluginDependencies(finalPath)
  if (depsResult.error) {
    logForDebugging(
      `Plugin dependency install warning for ${pluginId}: ${depsResult.error}`,
      { level: 'warn' },
    )
  }

  // Zip cache mode: convert directory to ZIP and remove the directory
  if (isPluginZipCacheEnabled()) {
    const zipPath = getVersionedZipCachePath(pluginId, version)
    await convertDirectoryToZipInPlace(finalPath, zipPath)
    finalPath = zipPath
  }

  if (
    resolved &&
    cacheResult.manifest.version &&
    resolved.version !== cacheResult.manifest.version
  ) {
    logForDebugging(
      `Tag ${resolved.ref} resolved to a commit whose plugin.json says version ${cacheResult.manifest.version} — using tag-derived ${resolved.version} for constraint checks`,
      { level: 'warn' },
    )
  }

  // Add to both V1 and V2 installed_plugins files with correct scope
  addInstalledPlugin(
    pluginId,
    {
      version,
      installedAt: now,
      lastUpdated: now,
      installPath: finalPath,
      gitCommitSha,
      ...(resolved && { resolvedVersion: resolved.version }),
      ...(auto && { auto: true }),
    },
    scope,
    projectPath,
  )

  return {
    path: finalPath,
    depConstraints: cacheResult.depConstraints,
    dependencies: cacheResult.manifest.dependencies,
  }
}

/**
 * Register a plugin installation without caching
 *
 * Used for local plugins that are already on disk and don't need remote caching.
 * External plugins should use cacheAndRegisterPlugin() instead.
 *
 * @param info - Plugin installation information
 * @param scope - Installation scope (user, project, local, or managed). Defaults to 'user'.
 *                'managed' scope is used for plugins registered from managed settings.
 * @param projectPath - Project path (required for project/local scopes)
 */
export function registerPluginInstallation(
  info: PluginInstallationInfo,
  scope: PluginScope = 'user',
  projectPath?: string,
): void {
  const now = getCurrentTimestamp()
  addInstalledPlugin(
    info.pluginId,
    {
      version: info.version || 'unknown',
      installedAt: now,
      lastUpdated: now,
      installPath: info.installPath,
    },
    scope,
    projectPath,
  )
}

/**
 * Parse plugin ID into components
 *
 * @param pluginId - Plugin ID in "plugin@marketplace" format
 * @returns Parsed components or null if invalid
 */
export function parsePluginId(
  pluginId: string,
): { name: string; marketplace: string } | null {
  const parts = pluginId.split('@')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null
  }

  return {
    name: parts[0],
    marketplace: parts[1],
  }
}

/**
 * Structured result from the install core. Wrappers format messages and
 * handle analytics/error-catching around this.
 */
export type InstallCoreResult =
  | { ok: true; closure: string[]; depNote: string }
  | { ok: false; reason: 'local-source-no-location'; pluginName: string }
  | { ok: false; reason: 'settings-write-failed'; message: string }
  | {
      ok: false
      reason: 'resolution-failed'
      resolution: ResolutionResult & { ok: false }
    }
  | { ok: false; reason: 'blocked-by-policy'; pluginName: string }
  | {
      ok: false
      reason: 'dependency-blocked-by-policy'
      pluginName: string
      blockedDependency: string
    }
  | {
      ok: false
      reason: 'marketplace-blocked-by-policy'
      pluginName: string
      marketplaceName: string
    }
  | {
      ok: false
      reason: 'dependency-marketplace-blocked-by-policy'
      pluginName: string
      blockedDependency: string
      marketplaceName: string
    }
  | {
      ok: false
      reason: 'range-conflict'
      dep: string
      ranges: string[]
      why: 'disjoint' | 'too-complex' | 'invalid' | 'installed-unsatisfied'
      installed?: string
    }
  | { ok: false; reason: 'no-matching-tag'; dep: string; range: string }

/**
 * Format a failed ResolutionResult into a user-facing message. Unified on
 * the richer CLI messages (the "Is the X marketplace added?" hint is useful
 * for UI users too).
 */
export function formatResolutionError(
  r: ResolutionResult & { ok: false },
): string {
  switch (r.reason) {
    case 'cycle':
      return `Dependency cycle: ${r.chain.join(' → ')}`
    case 'cross-marketplace': {
      const depMkt = parsePluginIdentifier(r.dependency).marketplace
      const where = depMkt
        ? `marketplace "${depMkt}"`
        : 'a different marketplace'
      const hint = depMkt
        ? ` Add "${depMkt}" to allowCrossMarketplaceDependenciesOn in the ROOT marketplace's marketplace.json (the marketplace of the plugin you're installing — only its allowlist applies; no transitive trust).`
        : ''
      return `Dependency "${r.dependency}" (required by ${r.requiredBy}) is in ${where}, which is not in the allowlist — cross-marketplace dependencies are blocked by default. Install it manually first.${hint}`
    }
    case 'not-found': {
      const { marketplace: depMkt } = parsePluginIdentifier(r.missing)
      return depMkt
        ? `Dependency "${r.missing}" (required by ${r.requiredBy}) not found. Is the "${depMkt}" marketplace added?`
        : `Dependency "${r.missing}" (required by ${r.requiredBy}) not found in any configured marketplace`
    }
  }
}

/**
 * Uninstall orphaned auto-installed dependencies at one scope and project:
 * their installation records and `enabledPlugins` entries. A plugin with no
 * other installation left also has its cached version marked orphaned and its
 * options (and, unless `deleteDataDir` is false, its data directory) deleted.
 * Returns the ids that were removed.
 */
export async function pruneOrphanedAutoDeps(
  orphans: ReadonlySet<string>,
  scope: PluginScope,
  projectPath: string | undefined,
  { deleteDataDir = true }: { deleteDataDir?: boolean } = {},
): Promise<string[]> {
  if (orphans.size === 0) return []
  const installations = loadInstalledPluginsFromDisk().plugins
  const lastInstallations: { id: string; installPath: string }[] = []
  const removed: string[] = []
  for (const pluginId of orphans) {
    const entries = installations[pluginId]
    const entry = entries?.find(
      e => e.scope === scope && e.projectPath === projectPath,
    )
    if (!entry) continue
    removePluginInstallation(pluginId, scope, projectPath)
    removed.push(pluginId)
    if ((entries?.length ?? 0) <= 1) {
      lastInstallations.push({ id: pluginId, installPath: entry.installPath })
    }
  }
  if (removed.length === 0) return []

  const settingSource = scopeToSettingSource(scope)
  const settings = getSettingsForSource(settingSource)
  const enabledPlugins: Record<string, boolean | string[] | undefined> = {
    ...settings?.enabledPlugins,
  }
  for (const pluginId of removed) enabledPlugins[pluginId] = undefined
  const { error } = updateSettingsForSource(settingSource, { enabledPlugins })
  if (error) {
    logForDebugging(
      `pruneOrphanedAutoDeps: settings write failed at ${scope}: ${error.message}`,
    )
  }
  clearAllCaches()
  for (const { id, installPath } of lastInstallations) {
    await markPluginVersionOrphaned(installPath)
    await deletePluginOptions(id)
    if (deleteDataDir) await deletePluginDataDir(id)
  }
  return removed
}

/**
 * Whether the plugin is enabled and recorded as installed at this scope and
 * project, and its install directory is still there.
 */
export async function isPluginInstalledOnDisk(
  pluginId: string,
  scope: 'user' | 'project' | 'local',
): Promise<boolean> {
  const settingSource = scopeToSettingSource(scope)
  if (!getEnabledPluginIdsForScope(settingSource).has(pluginId)) return false
  const projectPath = scope !== 'user' ? getCwd() : undefined
  const install = loadInstalledPluginsFromDisk().plugins[pluginId]?.find(
    entry => entry.scope === scope && entry.projectPath === projectPath,
  )
  if (!install) return false
  try {
    await getFsImplementation().stat(install.installPath)
    return true
  } catch (error) {
    if (isFsInaccessible(error)) return false
    throw error
  }
}

/**
 * The marketplace name in `pluginId` when that marketplace is registered and
 * enterprise policy blocks its source; undefined otherwise.
 */
function getBlockedMarketplaceName(
  pluginId: string,
  knownMarketplaces: KnownMarketplacesFile,
): string | undefined {
  const marketplace = parsePluginIdentifier(pluginId).marketplace
  const source = marketplace
    ? knownMarketplaces[marketplace]?.source
    : undefined
  return source && !isSourceAllowedByPolicy(source) ? marketplace : undefined
}

type BlockedManifestDependency = {
  ok: false
  blockedDependency: string
  blockedMarketplace?: string
}

/**
 * Resolves the dependencies a plugin's plugin.json declares that are not in
 * the install closure and either not enabled or listed in `forceInclude`. A
 * declared dependency that is not yet enabled and comes from a different
 * marketplace than the root (unless allowed), or one not found in any known
 * marketplace, is skipped with a warning; one blocked by policy fails the
 * whole resolution. The rest are registered in `depInfo` and returned as ids.
 */
async function resolveManifestDependencies(params: {
  rootManifestDeps: string[] | undefined
  pluginId: string
  closureSet: ReadonlySet<string>
  alreadyEnabled: ReadonlySet<string>
  forceInclude: ReadonlySet<string>
  rootMarketplace: string | undefined
  allowedCrossMarketplaces: ReadonlySet<string>
  knownMarketplaces: KnownMarketplacesFile
  depInfo: Map<
    string,
    { entry: PluginMarketplaceEntry; marketplaceInstallLocation: string }
  >
}): Promise<
  | BlockedManifestDependency
  | {
      ok: true
      ids: string[]
      blockedDependency?: undefined
      blockedMarketplace?: undefined
    }
> {
  const ids: string[] = []
  for (const rawDep of params.rootManifestDeps ?? []) {
    const dep = qualifyDependency(rawDep, params.pluginId)
    if (
      params.closureSet.has(dep) ||
      (params.alreadyEnabled.has(dep) && !params.forceInclude.has(dep))
    ) {
      continue
    }
    const depMarketplace = parsePluginIdentifier(dep).marketplace
    if (
      depMarketplace !== params.rootMarketplace &&
      !(depMarketplace && params.allowedCrossMarketplaces.has(depMarketplace)) &&
      !params.alreadyEnabled.has(dep)
    ) {
      logForDebugging(
        `${params.pluginId} plugin.json declares dependency "${dep}" in a different marketplace; not auto-installing — install it manually`,
        { level: 'warn' },
      )
      continue
    }
    if (isPluginBlockedByPolicy(dep)) return { ok: false, blockedDependency: dep }
    const blockedMarketplace = getBlockedMarketplaceName(
      dep,
      params.knownMarketplaces,
    )
    if (blockedMarketplace) {
      return { ok: false, blockedDependency: dep, blockedMarketplace }
    }
    const info = await getPluginById(dep)
    if (!info) {
      logForDebugging(
        `${params.pluginId} plugin.json declares dependency "${dep}" not found in any known marketplace; not auto-installing`,
        { level: 'warn' },
      )
      continue
    }
    params.depInfo.set(dep, info)
    ids.push(dep)
  }
  return { ok: true, ids }
}

/**
 * Core plugin install logic, shared by the CLI path (`installPluginOp`) and
 * the interactive UI path (`installPluginFromMarketplace`). Given a
 * pre-resolved marketplace entry, this:
 *
 *   1. Guards against local-source plugins without a marketplace install
 *      location (would silently no-op otherwise).
 *   2. Resolves the transitive dependency closure (when PLUGIN_DEPENDENCIES
 *      is on; trivial single-plugin closure otherwise). Installed
 *      dependencies whose version fails a loaded plugin's constraint are
 *      force-included.
 *   3. Writes the entire closure to enabledPlugins in one settings update
 *      (version-pinned entries keep their pin).
 *   4. Caches each closure member (downloads/copies sources as needed).
 *   5. Clears memoization caches.
 *   6. Logs the plugin_installed OTel event (with `trigger` when given).
 *
 * Returns a structured result. Message formatting, analytics, and top-level
 * error wrapping stay in the caller-specific wrappers.
 *
 * @param marketplaceInstallLocation Pass this if the caller already has it
 *   (from a prior marketplace search) to avoid a redundant lookup.
 */
export async function installResolvedPlugin({
  pluginId,
  entry,
  scope,
  marketplaceInstallLocation,
  trigger,
  auto,
}: {
  pluginId: string
  entry: PluginMarketplaceEntry
  scope: 'user' | 'project' | 'local'
  marketplaceInstallLocation?: string
  trigger?: 'cli' | 'ui' | 'dependency-resolution'
  // Record the root plugin as a dependency install too
  auto?: boolean
}): Promise<InstallCoreResult> {
  const settingSource = scopeToSettingSource(scope)

  // ── Policy guard ──
  // Org-blocked plugins (managed-settings.json enabledPlugins: false) cannot
  // be installed. Checked here so all install paths (CLI, UI, hint-triggered)
  // are covered in one place.
  if (isPluginBlockedByPolicy(pluginId)) {
    return { ok: false, reason: 'blocked-by-policy', pluginName: entry.name }
  }
  const knownMarketplaces = await loadKnownMarketplacesConfigSafe()
  const blockedMarketplace = getBlockedMarketplaceName(
    pluginId,
    knownMarketplaces,
  )
  if (blockedMarketplace) {
    return {
      ok: false,
      reason: 'marketplace-blocked-by-policy',
      pluginName: entry.name,
      marketplaceName: blockedMarketplace,
    }
  }

  // ── Resolve dependency closure ──
  // depInfo caches marketplace lookups so the materialize loop doesn't
  // re-fetch. Seed the root if the caller gave us its install location.
  const depInfo = new Map<
    string,
    { entry: PluginMarketplaceEntry; marketplaceInstallLocation: string }
  >()
  // Without this guard, a local-source root with undefined
  // marketplaceInstallLocation falls through: depInfo isn't seeded, the
  // materialize loop's `if (!info) continue` skips the root, and the user
  // sees "Successfully installed" while nothing is cached.
  if (isLocalPluginSource(entry.source) && !marketplaceInstallLocation) {
    return {
      ok: false,
      reason: 'local-source-no-location',
      pluginName: entry.name,
    }
  }
  if (marketplaceInstallLocation) {
    depInfo.set(pluginId, { entry, marketplaceInstallLocation })
  }

  const rootMarketplace = parsePluginIdentifier(pluginId).marketplace
  const allowedCrossMarketplaces = new Set(
    (rootMarketplace
      ? (await getMarketplaceCacheOnly(rootMarketplace))
          ?.allowCrossMarketplaceDependenciesOn
      : undefined) ?? [],
  )
  const projectPath = scope !== 'user' ? getCwd() : undefined
  // Only plugins that are both enabled in settings and recorded in
  // installed_plugins.json for this scope and project count as already
  // installed; an enabled but never-installed plugin is installed again.
  const installedPlugins = loadInstalledPluginsFromDisk().plugins
  const alreadyEnabled = new Set<string>()
  for (const id of getEnabledPluginIdsForScope(settingSource)) {
    if (
      installedPlugins[id]?.some(
        install =>
          install.scope === scope && install.projectPath === projectPath,
      )
    ) {
      alreadyEnabled.add(id)
    }
  }

  // ── Dependencies to install again ──
  // A loaded plugin's version constraint that the dependency's installed
  // version fails puts that dependency in the closure even when it is already
  // enabled, unless settings pin it or policy blocks it.
  const loaded = await loadAllPluginsCacheOnly()
  const allPlugins = loaded.enabled.concat(loaded.disabled)
  const installedVersions = new Map<string, string | undefined>()
  for (const plugin of allPlugins) {
    installedVersions.set(
      plugin.source,
      plugin.resolvedVersion ?? plugin.manifest.version,
    )
  }
  const scopeEnabledPlugins =
    getSettingsForSource(settingSource)?.enabledPlugins
  const forceInclude = new Set<string>()
  for (const plugin of allPlugins) {
    if (!plugin.depConstraints) continue
    for (const [dep, constraint] of plugin.depConstraints) {
      if (constraint.version === undefined) continue
      const qualified = qualifyDependency(dep, plugin.source)
      if (Array.isArray(scopeEnabledPlugins?.[qualified])) continue
      if (
        isPluginBlockedByPolicy(qualified) ||
        getBlockedMarketplaceName(qualified, knownMarketplaces)
      ) {
        logForDebugging(
          `installResolvedPlugin: ${qualified} version-unsatisfied but policy-blocked; not force-including`,
        )
        continue
      }
      if (
        !versionSatisfies(installedVersions.get(qualified), constraint.version)
      ) {
        forceInclude.add(qualified)
      }
    }
  }

  const resolution = await resolveDependencyClosure(
    pluginId,
    async id => {
      if (depInfo.has(id)) return depInfo.get(id)!.entry
      if (id === pluginId) return entry
      const info = await getPluginById(id)
      if (info) depInfo.set(id, info)
      return info?.entry ?? null
    },
    alreadyEnabled,
    allowedCrossMarketplaces,
    forceInclude,
  )
  if (!resolution.ok) {
    return { ok: false, reason: 'resolution-failed', resolution }
  }

  // ── Policy guard for transitive dependencies ──
  // The root plugin was already checked above, but any dependency in the
  // closure could also be policy-blocked. Check before writing to settings
  // so a non-blocked plugin can't pull in a blocked dependency.
  for (const id of resolution.closure) {
    if (id === pluginId || alreadyEnabled.has(id)) continue
    if (isPluginBlockedByPolicy(id)) {
      return {
        ok: false,
        reason: 'dependency-blocked-by-policy',
        pluginName: entry.name,
        blockedDependency: id,
      }
    }
    const blockedBy = getBlockedMarketplaceName(id, knownMarketplaces)
    if (blockedBy) {
      return {
        ok: false,
        reason: 'dependency-marketplace-blocked-by-policy',
        pluginName: entry.name,
        blockedDependency: id,
        marketplaceName: blockedBy,
      }
    }
  }

  // ── ACTION: write entire closure to settings in one call ──
  // Snapshot enabledPlugins first so a failed install can roll it back.
  const priorEnabledPlugins: Record<string, boolean | string[] | undefined> = {
    ...(getSettingsForSource(settingSource)?.enabledPlugins ?? {}),
  }
  const closureEnabled: Record<string, true | string[]> = {}
  for (const id of resolution.closure) {
    const prior = priorEnabledPlugins[id]
    closureEnabled[id] = Array.isArray(prior) ? prior : true
  }
  const { error } = updateSettingsForSource(settingSource, {
    enabledPlugins: {
      ...priorEnabledPlugins,
      ...closureEnabled,
    },
  })
  if (error) {
    return {
      ok: false,
      reason: 'settings-write-failed',
      message: error.message,
    }
  }

  // ── Materialize: cache each closure member ──
  function localSourcePathFor(info: {
    entry: PluginMarketplaceEntry
    marketplaceInstallLocation: string
  }): string | undefined {
    return isLocalPluginSource(info.entry.source)
      ? validatePathWithinBase(
          info.marketplaceInstallLocation,
          info.entry.source,
        )
      : undefined
  }

  const cachedIds = new Set<string>()
  const closure = resolution.closure

  function rollbackEnabledPlugins(): void {
    const restored: Record<string, boolean | string[] | undefined> = {}
    for (const id of closure) {
      restored[id] =
        id === pluginId &&
        cachedIds.has(id) &&
        !Array.isArray(priorEnabledPlugins[id])
          ? true
          : priorEnabledPlugins[id]
    }
    const { error: rollbackError } = updateSettingsForSource(settingSource, {
      enabledPlugins: restored,
    })
    if (rollbackError) {
      logForDebugging(
        `Failed to roll back enabledPlugins after install failure for ${pluginId}: ${rollbackError.message}. Retry may skip un-cached deps; manually disable then reinstall to recover.`,
        { level: 'error' },
      )
    }
  }

  let rootDependencies: string[] | undefined
  try {
    // Root wasn't pre-seeded (caller didn't pass marketplaceInstallLocation
    // for a non-local source). Fetch now; it's needed for the cache write.
    if (!depInfo.has(pluginId)) {
      const mktLocation = (await getPluginById(pluginId))
        ?.marketplaceInstallLocation
      if (mktLocation) {
        depInfo.set(pluginId, { entry, marketplaceInstallLocation: mktLocation })
      }
    }

    // Version constraints that installed plugins outside the closure place on
    // closure members
    const closureSet = new Set(closure)
    const installedConstraints = new Map<string, string[]>()
    for (const plugin of allPlugins) {
      if (!plugin.depConstraints) continue
      if (closureSet.has(plugin.source)) continue
      for (const [dep, constraint] of plugin.depConstraints) {
        if (constraint.version === undefined) continue
        const qualified = qualifyDependency(dep, plugin.source)
        const ranges = installedConstraints.get(qualified)
        if (ranges) ranges.push(constraint.version)
        else installedConstraints.set(qualified, [constraint.version])
      }
    }

    // Constraints contributed by plugins cached during this install
    const newConstraints = new Map<string, string[]>()
    // `git ls-remote` results shared by every range resolution in this install
    const lsRemoteCache = new Map<string, Promise<string>>()

    // Resolves the version constraints on one closure member, then caches and
    // registers it. Does not roll back on failure; the caller does.
    async function cacheClosureMember(id: string): Promise<
      | { ok: true; dependencies: string[] | undefined }
      | Extract<
          InstallCoreResult,
          { reason: 'range-conflict' | 'no-matching-tag' }
        >
    > {
      const info = depInfo.get(id)
      if (!info) return { ok: true, dependencies: undefined }

      const ranges = [
        ...(newConstraints.get(id) ?? []),
        ...(installedConstraints.get(id) ?? []),
      ]

      let resolvedTag: ResolvedVersionTag | undefined
      if (ranges.length > 0) {
        const merged = intersectVersionRanges(ranges)
        if (!merged.ok) {
          return {
            ok: false,
            reason: 'range-conflict',
            dep: id,
            ranges,
            why: merged.reason,
          }
        }
        if (merged.range !== '*') {
          const repoUrl = getGitUrlForPluginSource(info.entry.source)
          if (repoUrl !== null) {
            const tag = await resolveVersionRange(
              repoUrl,
              info.entry.name,
              merged.range,
              lsRemoteCache,
            )
            if (tag === null) {
              return {
                ok: false,
                reason: 'no-matching-tag',
                dep: id,
                range: merged.range,
              }
            }
            resolvedTag = tag
          }
        }
      }

      const cached = await cacheAndRegisterPlugin(
        id,
        info.entry,
        scope,
        projectPath,
        localSourcePathFor(info),
        resolvedTag,
        auto === true || id !== pluginId,
        info.marketplaceInstallLocation,
      )
      cachedIds.add(id)
      for (const [dep, constraint] of cached.depConstraints ?? []) {
        if (constraint.version === undefined) continue
        const qualified = qualifyDependency(dep, id)
        const existing = newConstraints.get(qualified)
        if (existing) existing.push(constraint.version)
        else newConstraints.set(qualified, [constraint.version])
      }
      return { ok: true, dependencies: cached.dependencies ?? [] }
    }

    // The closure lists dependencies first. Walk it in reverse so a plugin is
    // cached before its dependencies, and the constraints its manifest places
    // on them are known when they are resolved. A failure on a force-included
    // dependency skips it instead of failing the install.
    for (let i = resolution.closure.length - 1; i >= 0; i--) {
      const id = resolution.closure[i]
      if (id === undefined) continue
      const isForced = id !== pluginId && alreadyEnabled.has(id)
      let result: Awaited<ReturnType<typeof cacheClosureMember>>
      try {
        result = await cacheClosureMember(id)
      } catch (error) {
        if (isForced) {
          logForDebugging(
            `installResolvedPlugin: force-included ${id} fetch threw (${error instanceof Error ? error.message : String(error)}); skipping (pinner stays demoted)`,
          )
          continue
        }
        throw error
      }
      if (!result.ok) {
        if (isForced) {
          logForDebugging(
            (result as { reason: string }).reason === 'range-conflict'
              ? `installResolvedPlugin: force-included ${id} has disjoint pinner ranges ${(result as { ranges: string[] }).ranges.join(', ')}; skipping (pinner stays demoted)`
              : `installResolvedPlugin: force-included ${id} has no tag satisfying ${(result as { range: string }).range}; skipping (pinner stays demoted)`,
          )
          continue
        }
        rollbackEnabledPlugins()
        return result as Extract<InstallCoreResult, { ok: false }>
      }
      if (id === pluginId) rootDependencies = result.dependencies
    }

    // Already-enabled dependencies constrained by plugins cached here keep
    // their installed version, which must satisfy the merged range
    const rootManifestIds = new Set(
      (rootDependencies ?? []).map(dep => qualifyDependency(dep, pluginId)),
    )
    for (const [dep, newRanges] of newConstraints) {
      if (
        closureSet.has(dep) ||
        (forceInclude.has(dep) && rootManifestIds.has(dep)) ||
        !alreadyEnabled.has(dep)
      ) {
        continue
      }
      const ranges = newRanges.concat(installedConstraints.get(dep) ?? [])
      const merged = intersectVersionRanges(ranges)
      if (!merged.ok) {
        rollbackEnabledPlugins()
        return {
          ok: false,
          reason: 'range-conflict',
          dep,
          ranges,
          why: (merged as Extract<typeof merged, { ok: false }>).reason,
        }
      }
      const installed = installedVersions.get(dep)
      if (merged.range !== '*' && !versionSatisfies(installed, merged.range)) {
        rollbackEnabledPlugins()
        return {
          ok: false,
          reason: 'range-conflict',
          dep,
          ranges,
          why: 'installed-unsatisfied',
          installed,
        }
      }
    }

    // Dependencies declared in the root's plugin.json that the closure lacks
    const manifestResolution = await resolveManifestDependencies({
      rootManifestDeps: rootDependencies,
      pluginId,
      closureSet,
      alreadyEnabled,
      forceInclude,
      rootMarketplace,
      allowedCrossMarketplaces,
      knownMarketplaces,
      depInfo,
    })
    if (!manifestResolution.ok) {
      rollbackEnabledPlugins()
      if (manifestResolution.blockedMarketplace) {
        return {
          ok: false,
          reason: 'dependency-marketplace-blocked-by-policy',
          pluginName: entry.name,
          blockedDependency: manifestResolution.blockedDependency,
          marketplaceName: manifestResolution.blockedMarketplace,
        }
      }
      return {
        ok: false,
        reason: 'dependency-blocked-by-policy',
        pluginName: entry.name,
        blockedDependency: manifestResolution.blockedDependency,
      }
    }
    if (manifestResolution.ids.length > 0) {
      for (const id of manifestResolution.ids) {
        closureSet.add(id)
        closure.push(id)
      }
      const manifestEnabled: Record<string, true> = {}
      for (const id of manifestResolution.ids) manifestEnabled[id] = true
      const { error: manifestError } = updateSettingsForSource(settingSource, {
        enabledPlugins: {
          ...(getSettingsForSource(settingSource)?.enabledPlugins ?? {}),
          ...manifestEnabled,
        },
      })
      if (manifestError) {
        rollbackEnabledPlugins()
        return {
          ok: false,
          reason: 'settings-write-failed',
          message: manifestError.message,
        }
      }
      for (const id of manifestResolution.ids) {
        const isForced = alreadyEnabled.has(id)
        let result: Awaited<ReturnType<typeof cacheClosureMember>>
        try {
          result = await cacheClosureMember(id)
        } catch (error) {
          if (isForced) {
            logForDebugging(
              `installResolvedPlugin: force-included ${id} fetch threw (${error instanceof Error ? error.message : String(error)}); skipping (pinner stays demoted)`,
            )
            continue
          }
          throw error
        }
        if (!result.ok) {
          if (isForced) {
            logForDebugging(
              `installResolvedPlugin: force-included ${id} ${(result as { reason: string }).reason}; skipping (pinner stays demoted)`,
            )
            continue
          }
          rollbackEnabledPlugins()
          return result as Extract<InstallCoreResult, { ok: false }>
        }
      }
    }
  } catch (error) {
    rollbackEnabledPlugins()
    throw error
  }

  if (rootDependencies !== undefined) {
    const manifestDependencies = new Set(
      rootDependencies.map(dep => qualifyDependency(dep, pluginId)),
    )
    for (const dep of entry.dependencies ?? []) {
      const qualified = qualifyDependency(dep, pluginId)
      if (!manifestDependencies.has(qualified)) {
        logForDebugging(
          `Marketplace entry for ${pluginId} lists dependency "${dep}" not present in plugin.json — catalog may be stale`,
        )
      }
    }
  }

  clearAllCaches()

  const marketplace = parsePluginIdentifier(pluginId).marketplace
  const isOfficial = isOfficialMarketplaceName(marketplace)
  // Third-party plugin and marketplace names are only sent with
  // OTEL_LOG_TOOL_DETAILS
  const canLogNames = isOfficial || isToolDetailsLoggingEnabled()
  void logOTelEvent('plugin_installed', {
    ...(canLogNames && { 'plugin.name': entry.name }),
    ...(canLogNames && entry.version && { 'plugin.version': entry.version }),
    ...(canLogNames && marketplace && { 'marketplace.name': marketplace }),
    'marketplace.is_official': String(isOfficial),
    ...(trigger && { 'install.trigger': trigger }),
  })

  const depNote = formatDependencyCountSuffix(
    [...cachedIds].filter(id => id !== pluginId),
  )
  return { ok: true, closure: resolution.closure, depNote }
}

/**
 * Result of a plugin installation operation
 */
export type InstallPluginResult =
  | { success: true; message: string; depNote: string }
  | { success: false; error: string }

/**
 * Parameters for installing a plugin from marketplace
 */
export type InstallPluginParams = {
  pluginId: string
  entry: PluginMarketplaceEntry
  marketplaceName: string
  scope?: 'user' | 'project' | 'local'
  trigger?: 'hint' | 'user'
}

/**
 * Install a single plugin from a marketplace with the specified scope.
 * Interactive-UI wrapper around `installResolvedPlugin` — adds try/catch,
 * analytics, and UI-style message formatting.
 */
export async function installPluginFromMarketplace({
  pluginId,
  entry,
  marketplaceName,
  scope = 'user',
  trigger = 'user',
}: InstallPluginParams): Promise<InstallPluginResult> {
  try {
    // Look up the marketplace install location for local-source plugins.
    // Without this, plugins with relative-path sources fail from the
    // interactive UI path (/plugin install) even though the CLI path works.
    const pluginInfo = await getPluginById(pluginId)
    const marketplaceInstallLocation = pluginInfo?.marketplaceInstallLocation

    const result = await installResolvedPlugin({
      pluginId,
      entry,
      scope,
      marketplaceInstallLocation,
      trigger: 'ui',
    })

    if (!result.ok) {
      switch (result.reason) {
        case 'local-source-no-location':
          return {
            success: false,
            error: `Cannot install local plugin "${result.pluginName}" without marketplace install location`,
          }
        case 'settings-write-failed':
          return {
            success: false,
            error: `Failed to update settings: ${result.message}`,
          }
        case 'resolution-failed':
          return {
            success: false,
            error: formatResolutionError(result.resolution),
          }
        case 'blocked-by-policy':
          return {
            success: false,
            error: `Plugin "${result.pluginName}" is blocked by your organization's policy and cannot be installed`,
          }
        case 'dependency-blocked-by-policy':
          return {
            success: false,
            error: `Cannot install "${result.pluginName}": dependency "${result.blockedDependency}" is blocked by your organization's policy`,
          }
        case 'marketplace-blocked-by-policy':
          return {
            success: false,
            error: `Cannot install "${result.pluginName}": marketplace "${result.marketplaceName}" is blocked by your organization's policy`,
          }
        case 'dependency-marketplace-blocked-by-policy':
          return {
            success: false,
            error: `Cannot install "${result.pluginName}": dependency "${result.blockedDependency}" is from marketplace "${result.marketplaceName}", which is blocked by your organization's policy`,
          }
        case 'range-conflict': {
          const prefix = result.dep === pluginId ? 'Plugin' : 'Dependency'
          return {
            success: false,
            error: formatRangeConflict(
              prefix,
              result.dep,
              result.ranges,
              result.why,
              (result as { installed?: string }).installed,
            ),
          }
        }
        case 'no-matching-tag': {
          const prefix = result.dep === pluginId ? 'Plugin' : 'Dependency'
          return {
            success: false,
            error: formatNoMatchingTag(prefix, result.dep, result.range),
          }
        }
      }
    }

    // _PROTO_* routes to PII-tagged plugin_name/marketplace_name BQ columns.
    // plugin_id kept in additional_metadata (redacted to 'third-party' for
    // non-official) because dbt external_claude_code_plugin_installs.sql
    // extracts $.plugin_id for official-marketplace install tracking. Other
    // plugin lifecycle events drop the blob key — no downstream consumers.
    logEvent('tengu_plugin_installed', {
      ...buildPluginAttributionFields(
        entry.name,
        marketplaceName,
        getManagedPluginNames(),
      ),
      plugin_id: (isOfficialMarketplaceName(marketplaceName)
        ? pluginId
        : 'third-party') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      trigger:
        trigger as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      install_source: (trigger === 'hint'
        ? 'ui-suggestion'
        : 'ui-discover') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(entry.version && {
        version:
          entry.version as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
    })

    return {
      success: true,
      message: `✓ Installed ${entry.name}${result.depNote}. Run /reload-plugins to activate.`,
      depNote: result.depNote,
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err)
    logForDebugging(
      `installPluginFromMarketplace failed for ${pluginId}: ${errorMessage}`,
      { level: 'error' },
    )
    return { success: false, error: `Failed to install: ${errorMessage}` }
  }
}
