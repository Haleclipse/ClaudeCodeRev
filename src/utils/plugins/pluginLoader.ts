/**
 * Plugin Loader Module
 *
 * This module is responsible for discovering, loading, and validating Claude Code plugins
 * from various sources including marketplaces and git repositories.
 *
 * NPM packages are also supported but must be referenced through marketplaces - the marketplace
 * entry contains the NPM package information.
 *
 * Plugin Discovery Sources (in order of precedence):
 * 1. Marketplace-based plugins (plugin@marketplace format in settings)
 * 2. Session-only plugins (from --plugin-dir CLI flag or SDK plugins option)
 *
 * Plugin Directory Structure:
 * ```
 * my-plugin/
 * ├── plugin.json          # Optional manifest with metadata
 * ├── commands/            # Custom slash commands
 * │   ├── build.md
 * │   └── deploy.md
 * ├── agents/              # Custom AI agents
 * │   └── test-runner.md
 * └── hooks/               # Hook configurations
 *     └── hooks.json       # Hook definitions
 * ```
 *
 * The loader handles:
 * - Plugin manifest validation
 * - Hooks configuration loading and variable resolution
 * - Duplicate name detection
 * - Enable/disable state management
 * - Error collection and reporting
 */

import { createWriteStream } from 'fs'
import {
  copyFile,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
} from 'fs/promises'
import memoize from 'lodash-es/memoize.js'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'path'
import pMap from 'p-map'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import {
  getInlinePlugins,
  getInlinePluginUrls,
  getOriginalCwd,
} from '../../bootstrap/state.js'
import {
  BUILTIN_MARKETPLACE_NAME,
  getBuiltinPlugins,
} from '../../plugins/builtinPlugins.js'
import type {
  LoadedPlugin,
  PluginComponent,
  PluginDependencyConstraint,
  PluginError,
  PluginLoadResult,
  PluginManifest,
  PluginWarning,
} from '../../types/plugin.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../../services/analytics/featureHealth.js'
import { logEvent } from '../../services/analytics/index.js'
import { count } from '../array.js'
import { getGlobalConfig } from '../config.js'
import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import {
  errorMessage,
  getErrnoCode,
  getErrnoPath,
  isENOENT,
  isFsInaccessible,
  toError,
} from '../errors.js'
import { execFileNoThrow, execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import { pathExists } from '../file.js'
import { getFsImplementation } from '../fsOperations.js'
import { findCanonicalGitRoot, gitExe } from '../git.js'
import { lazySchema } from '../lazySchema.js'
import { logError } from '../log.js'
import { normalizePathForConfigKey, shortenHomePath } from '../path.js'
import { getProxyFetchOptions } from '../proxy.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
} from '../settings/settings.js'
import {
  clearPluginSettingsBase,
  getPluginSettingsBase,
  resetSettingsCache,
  setPluginSettingsBase,
} from '../settings/settingsCache.js'
import type { HooksSettings } from '../settings/types.js'
import { SettingsSchema } from '../settings/types.js'
import { sleep } from '../sleep.js'
import { jsonParse, jsonStringify } from '../slowOperations.js'
import { plural, textBefore } from '../stringUtils.js'
import { logPluginFolderShadowed } from '../telemetry/pluginTelemetry.js'
import { getAddDirEnabledPlugins } from './addDirPluginSettings.js'
import {
  parseDependencyConstraints,
  verifyAndDemote,
} from './dependencyResolver.js'
import { classifyFetchError, logPluginFetch } from './fetchTelemetry.js'
import { checkGitAvailable } from './gitAvailability.js'
import {
  GIT_NO_PROMPT_ENV,
  GIT_SSH_BATCH_MODE_ARGS,
  prefersHttpsForGitHub,
} from './gitNonInteractive.js'
import {
  getInMemoryInstalledPlugins,
  isInstallationRelevantToCurrentProject,
} from './installedPluginsManager.js'
import {
  hasLiveInUseMarker,
  IN_USE_DIR_NAME,
  writeInUseMarker,
} from './inUseMarkers.js'
import { getManagedPluginNames } from './managedPlugins.js'
import { formatSourceForDisplay } from './marketplaceHelpers.js'
import {
  getMarketplaceCacheOnly,
  getPluginByIdCacheOnly,
  loadKnownMarketplacesConfigSafe,
} from './marketplaceManager.js'
import { installPluginDependencies } from './pluginDependencies.js'
import { getPluginSeedDirs, getPluginsDirectory } from './pluginDirectories.js'
import {
  INLINE_MARKETPLACE_NAME,
  isDirectoryMarketplaceName,
  parsePluginIdentifier,
  SKILLS_DIR_MARKETPLACE_NAME,
} from './pluginIdentifier.js'
import { validatePathWithinBase } from './pluginInstallationHelpers.js'
import {
  getBlockedMarketplaces,
  getStrictKnownMarketplaces,
  isSourceAllowedByPolicy,
  isSourceInBlocklist,
} from './pluginPolicy.js'
import { PLUGIN_SETTINGS_KEYS } from './pluginSettingsKeys.js'
import { calculatePluginVersion } from './pluginVersioning.js'
import {
  type CommandMetadata,
  isLocalMarketplaceSource,
  type MarketplaceSource,
  PluginHooksSchema,
  PluginIdSchema,
  type PluginInstallationEntry,
  PluginManifestSchema,
  type PluginMarketplaceEntry,
  type PluginMonitor,
  PluginMonitorsSchema,
  type PluginSource,
} from './schemas.js'
import {
  listSkillsDirPluginCandidates,
  shouldLoadSkillsDirPlugin,
  type SkillsDirPluginCandidate,
} from './skillsDirPlugins.js'
// Side-effect import; no visible usage.
import './unusedPluginSkillModule.js'
import {
  convertDirectoryToZipInPlace,
  extractZipToDirectory,
  getSessionPluginCachePath,
  isPluginZipCacheEnabled,
} from './zipCache.js'

/**
 * A plugin's install path as `claude plugin list` shows it: relative to the
 * project for a project-scope plugin under <project>/.claude/skills/, the
 * home directory shortened to ~ otherwise.
 */
export function displaySkillsDirPath(plugin: LoadedPlugin): string {
  if (plugin.scope === 'project') {
    const skillsDir = join(getOriginalCwd(), '.claude', 'skills')
    if (plugin.path.startsWith(skillsDir + sep)) {
      return '.' + sep + relative(getOriginalCwd(), plugin.path)
    }
  }
  return shortenHomePath(plugin.path)
}

/**
 * Get the path where plugin cache is stored
 */
export function getPluginCachePath(): string {
  return join(getPluginsDirectory(), 'cache')
}

/**
 * Compute the versioned cache path under a specific base plugins directory.
 * Used to probe both primary and seed caches.
 *
 * @param baseDir - Base plugins directory (e.g. getPluginsDirectory() or seed dir)
 * @param pluginId - Plugin identifier in format "name@marketplace"
 * @param version - Version string (semver, git SHA, etc.)
 * @returns Absolute path to versioned plugin directory under baseDir
 */
export function getVersionedCachePathIn(
  baseDir: string,
  pluginId: string,
  version: string,
): string {
  const { name: pluginName, marketplace } = parsePluginIdentifier(pluginId)
  const sanitizedMarketplace = (marketplace || 'unknown').replace(
    /[^a-zA-Z0-9\-_]/g,
    '-',
  )
  const sanitizedPlugin = (pluginName || pluginId).replace(
    /[^a-zA-Z0-9\-_]/g,
    '-',
  )
  // Sanitize version to prevent path traversal attacks
  let sanitizedVersion = version.replace(/[^a-zA-Z0-9\-_.]/g, '-')
  if (sanitizedVersion === '.' || sanitizedVersion === '..') {
    sanitizedVersion = '-'
  }
  return join(
    baseDir,
    'cache',
    sanitizedMarketplace,
    sanitizedPlugin,
    sanitizedVersion,
  )
}

/**
 * Get versioned cache path for a plugin under the primary plugins directory.
 * Format: ~/.claude/plugins/cache/{marketplace}/{plugin}/{version}/
 *
 * @param pluginId - Plugin identifier in format "name@marketplace"
 * @param version - Version string (semver, git SHA, etc.)
 * @returns Absolute path to versioned plugin directory
 */
export function getVersionedCachePath(
  pluginId: string,
  version: string,
): string {
  return getVersionedCachePathIn(getPluginsDirectory(), pluginId, version)
}

// Entries that don't count as cached plugin content
const NON_CONTENT_CACHE_ENTRIES = new Set([
  'node_modules',
  '.orphaned_at',
  IN_USE_DIR_NAME,
])

/**
 * Whether a cache directory holds anything besides NON_CONTENT_CACHE_ENTRIES.
 * An inaccessible directory counts as not populated.
 */
export async function cacheDirHasPluginContent(dirPath: string): Promise<boolean> {
  let entries: string[]
  try {
    entries = await readdir(dirPath)
  } catch (error) {
    if (isFsInaccessible(error)) return false
    throw error
  }
  return entries.some(entry => !NON_CONTENT_CACHE_ENTRIES.has(entry))
}

/**
 * Whether a directory has the component paths its marketplace entry declares
 * (agents, skills as directories, commands). A path that leaves the directory
 * counts as present. True without an entry or a declaration.
 */
export async function cacheMatchesDeclaredPaths(
  cachePath: string,
  entry: PluginMarketplaceEntry | undefined,
  pluginId: string,
): Promise<boolean> {
  if (!entry) return true
  const declared: { relPath: string; mustBeDirectory: boolean }[] = []

  function addPaths(value: unknown, mustBeDirectory: boolean): void {
    if (!value) return
    for (const relPath of Array.isArray(value) ? value : [value]) {
      if (typeof relPath === 'string') {
        declared.push({ relPath, mustBeDirectory })
      }
    }
  }

  addPaths(entry.agents, false)
  addPaths(entry.skills, true)
  if (typeof entry.commands === 'string' || Array.isArray(entry.commands)) {
    addPaths(entry.commands, false)
  } else if (entry.commands && typeof entry.commands === 'object') {
    for (const command of Object.values(entry.commands)) {
      if (command && typeof command === 'object' && command.source) {
        declared.push({ relPath: command.source, mustBeDirectory: false })
      }
    }
  }
  if (declared.length === 0) return true

  const checks = await Promise.all(
    declared.map(async ({ relPath, mustBeDirectory }) => {
      const fullPath = resolveContainedPluginPath(cachePath, relPath)
      if (fullPath === null) return { relPath, ok: true }
      try {
        const stats = await stat(fullPath)
        return { relPath, ok: mustBeDirectory ? stats.isDirectory() : true }
      } catch {
        return { relPath, ok: false }
      }
    }),
  )
  const missing = checks.filter(check => !check.ok).map(check => check.relPath)
  if (missing.length > 0) {
    logForDebugging(
      `Cache at ${cachePath} for ${pluginId} is missing entry-declared component paths (${missing.join(', ')}); treating as stale`,
    )
    return false
  }
  return true
}

// A version loaded from the cache is in use: drop its orphan marker
async function removeOrphanedMarker(versionPath: string): Promise<void> {
  await rm(join(versionPath, '.orphaned_at'), { force: true }).catch(() => {})
}

/**
 * Pick which installation record of a plugin to load: among the records
 * relevant to the current project, the first whose installPath is actually
 * there (a .zip file, or a populated cache directory), else the first.
 */
async function pickUsableInstallation(
  installations: PluginInstallationEntry[] | undefined,
): Promise<PluginInstallationEntry | undefined> {
  const relevant = installations?.filter(
    isInstallationRelevantToCurrentProject,
  )
  if (!relevant || relevant.length === 0) return
  if (relevant.length === 1) return relevant[0]
  for (const installation of relevant) {
    const installPath = installation.installPath
    if (!installPath) continue
    if (
      installPath.endsWith('.zip')
        ? await pathExists(installPath)
        : await cacheDirHasPluginContent(installPath)
    ) {
      return installation
    }
  }
  return relevant[0]
}

/**
 * Get versioned ZIP cache path for a plugin.
 * This is the zip cache variant of getVersionedCachePath.
 */
export function getVersionedZipCachePath(
  pluginId: string,
  version: string,
): string {
  return `${getVersionedCachePath(pluginId, version)}.zip`
}

/**
 * Probe seed directories for a populated cache at this plugin version.
 * Seeds are checked in precedence order; first hit wins. Returns null if no
 * seed is configured or none contains a populated directory at this version.
 */
async function probeSeedCache(
  pluginId: string,
  version: string,
): Promise<string | null> {
  for (const seedDir of getPluginSeedDirs()) {
    const seedPath = getVersionedCachePathIn(seedDir, pluginId, version)
    try {
      const entries = await readdir(seedPath)
      if (entries.length > 0) return seedPath
    } catch {
      // Try next seed
    }
  }
  return null
}

/**
 * When the computed version is 'unknown', probe seed/cache/<m>/<p>/ for an
 * actual version dir. Handles the first-boot chicken-and-egg where the
 * version can only be known after cloning, but seed already has the clone.
 *
 * Per seed, only matches when exactly one version exists (typical BYOC case).
 * Multiple versions within a single seed → ambiguous → try next seed.
 * Seeds are checked in precedence order; first match wins.
 */
export async function probeSeedCacheAnyVersion(
  pluginId: string,
): Promise<string | null> {
  for (const seedDir of getPluginSeedDirs()) {
    // The parent of the version dir — computed the same way as
    // getVersionedCachePathIn, just without the version component.
    const pluginDir = dirname(getVersionedCachePathIn(seedDir, pluginId, '_'))
    try {
      const versions = await readdir(pluginDir)
      if (versions.length !== 1) continue
      const versionDir = join(pluginDir, versions[0]!)
      const entries = await readdir(versionDir)
      if (entries.length > 0) return versionDir
    } catch {
      // Try next seed
    }
  }
  return null
}

/**
 * Get legacy (non-versioned) cache path for a plugin.
 * Format: ~/.claude/plugins/cache/{plugin-name}/
 *
 * Used for backward compatibility with existing installations.
 *
 * @param pluginName - Plugin name (without marketplace suffix)
 * @returns Absolute path to legacy plugin directory
 */
export function getLegacyCachePath(pluginName: string): string {
  const cachePath = getPluginCachePath()
  return join(cachePath, pluginName.replace(/[^a-zA-Z0-9\-_]/g, '-'))
}

/**
 * Resolve plugin path with fallback to legacy location.
 *
 * Always:
 * 1. Try versioned path first if version is provided
 * 2. Fall back to legacy path for existing installations
 * 3. Return versioned path for new installations
 *
 * @param pluginId - Plugin identifier in format "name@marketplace"
 * @param version - Optional version string
 * @returns Absolute path to plugin directory
 */
export async function resolvePluginPath(
  pluginId: string,
  version?: string,
): Promise<string> {
  // Try versioned path first
  if (version) {
    const versionedPath = getVersionedCachePath(pluginId, version)
    if (await pathExists(versionedPath)) {
      return versionedPath
    }
  }

  // Fall back to legacy path for existing installations
  const pluginName = parsePluginIdentifier(pluginId).name || pluginId
  const legacyPath = getLegacyCachePath(pluginName)
  if (await pathExists(legacyPath)) {
    return legacyPath
  }

  // Return versioned path for new installations
  return version ? getVersionedCachePath(pluginId, version) : legacyPath
}

/** Whether `path` is `base` or lies under it. */
function isPathWithin(path: string, base: string): boolean {
  if (path === base) return true
  const prefix = base.endsWith(sep) ? base : base + sep
  return path.startsWith(prefix)
}

/**
 * Recursively copy a directory.
 * Symlinks that resolve inside sourceRoot are recreated as relative links
 * under destRoot. Links that leave sourceRoot for a place inside
 * containmentRoot are replaced by a copy of their target, unless the target
 * holds sourceRoot. Other links that leave the tree are skipped, as are broken
 * ones, except relative links that point inside sourceRoot.
 * Exported for testing purposes.
 */
export async function copyDir(
  src: string,
  dest: string,
  sourceRoot: string = src,
  destRoot: string = dest,
  containmentRoot: string = sourceRoot,
  visited: Set<string> = new Set(),
): Promise<void> {
  await getFsImplementation().mkdir(dest)

  // When dest is inside src, skip the top-level entry that leads to dest so
  // the copy doesn't recurse into itself (ENAMETOOLONG)
  const resolvedSrcDir = resolve(src)
  const resolvedDestDir = resolve(dest)
  const skipEntryName = resolvedDestDir.startsWith(resolvedSrcDir + sep)
    ? relative(resolvedSrcDir, resolvedDestDir).split(sep)[0]
    : undefined
  const entries = await readdir(src, { withFileTypes: true })

  for (const entry of entries) {
    if (skipEntryName !== undefined && entry.name === skipEntryName) continue
    const srcPath = join(src, entry.name)
    const destPath = join(dest, entry.name)

    if (entry.isDirectory()) {
      await copyDir(
        srcPath,
        destPath,
        sourceRoot,
        destRoot,
        containmentRoot,
        visited,
      )
    } else if (entry.isFile()) {
      await copyFile(srcPath, destPath)
    } else if (entry.isSymbolicLink()) {
      // Unreadable link: skip it. EINVAL (not a symlink) is expected noise;
      // anything else is logged.
      let linkTarget: string
      try {
        linkTarget = await readlink(srcPath)
      } catch (e) {
        if (getErrnoCode(e) !== 'EINVAL') {
          logForDebugging(
            `copyDir: readlink failed for ${srcPath}: ${errorMessage(e)}`,
            { level: 'warn' },
          )
        }
        continue
      }

      // Resolve the symlink to get the actual target path
      // This prevents circular symlinks when src and dest overlap (e.g., via symlink chains)
      let resolvedTarget: string
      try {
        resolvedTarget = await realpath(srcPath)
      } catch {
        // A relative link into the tree is kept as it is
        if (!isAbsolute(linkTarget)) {
          const target = resolve(dirname(srcPath), linkTarget)
          if (isPathWithin(target, resolve(sourceRoot))) {
            await symlink(linkTarget, destPath)
            continue
          }
        }
        logForDebugging(
          `copyDir: skipping broken symlink ${srcPath} -> ${linkTarget}`,
        )
        continue
      }

      // Resolve the source root to handle symlinked source dirs
      let resolvedSrc: string
      try {
        resolvedSrc = await realpath(sourceRoot)
      } catch {
        resolvedSrc = sourceRoot
      }

      let resolvedContainment: string
      try {
        resolvedContainment = await realpath(containmentRoot)
      } catch {
        resolvedContainment = containmentRoot
      }

      // Check if target is within the source tree (using proper path prefix matching)
      if (isPathWithin(resolvedTarget, resolvedSrc)) {
        // Target is within source tree - create relative symlink that preserves
        // the same structure in the destination
        const targetRelativeToSrc = relative(resolvedSrc, resolvedTarget)
        const destTargetPath = join(destRoot, targetRelativeToSrc)
        const relativeLinkPath = relative(dirname(destPath), destTargetPath)
        await symlink(relativeLinkPath, destPath)
      } else if (
        isPathWithin(resolvedTarget, resolvedContainment) &&
        !isPathWithin(resolvedSrc, resolvedTarget)
      ) {
        // Outside the source tree but inside the containment root: copy the
        // target itself
        if (visited.has(resolvedTarget)) {
          logForDebugging(
            `copyDir: skipping cyclic symlink target ${srcPath} -> ${resolvedTarget}`,
          )
          continue
        }
        const targetStats = await stat(resolvedTarget).catch(e => {
          logForDebugging(
            `copyDir: stat failed while materializing ${srcPath} -> ${resolvedTarget}: ${errorMessage(e)}`,
            { level: 'warn' },
          )
          return
        })
        if (!targetStats) continue
        if (targetStats.isFile()) {
          await copyFile(resolvedTarget, destPath)
        } else if (targetStats.isDirectory()) {
          visited.add(resolvedTarget)
          try {
            await copyDir(
              resolvedTarget,
              destPath,
              resolvedTarget,
              destPath,
              containmentRoot,
              visited,
            )
          } finally {
            visited.delete(resolvedTarget)
          }
        } else {
          logForDebugging(
            `copyDir: skipping non-regular symlink target ${srcPath} -> ${resolvedTarget}`,
          )
        }
      } else {
        logForDebugging(
          `copyDir: skipping symlink escaping containment root: ${srcPath} -> ${resolvedTarget}`,
        )
      }
    }
  }
}

/**
 * Copy plugin files to versioned cache directory.
 *
 * For local plugins: Uses entry.source from marketplace.json as the single source of truth.
 * For remote plugins: Falls back to copying sourcePath (the downloaded content).
 *
 * @param sourcePath - Path to the plugin source (used as fallback for remote plugins)
 * @param pluginId - Plugin identifier in format "name@marketplace"
 * @param version - Version string for versioned path
 * @param entry - Optional marketplace entry containing the source field
 * @param marketplaceDir - Marketplace directory for resolving entry.source (undefined for remote plugins)
 * @returns Path to the cached plugin directory
 * @throws Error if the source directory is not found
 * @throws Error if the destination directory is empty after copy
 */
export async function copyPluginToVersionedCache(
  sourcePath: string,
  pluginId: string,
  version: string,
  entry?: PluginMarketplaceEntry,
  marketplaceDir?: string,
): Promise<string> {
  // When zip cache is enabled, the canonical format is a ZIP file
  const zipCacheMode = isPluginZipCacheEnabled()
  const cachePath = getVersionedCachePath(pluginId, version)
  const zipPath = getVersionedZipCachePath(pluginId, version)

  // An existing ZIP is returned as is; an existing directory may be removed and
  // copied again (see below)
  if (zipCacheMode) {
    if (await pathExists(zipPath)) {
      logForDebugging(
        `Plugin ${pluginId} version ${version} already cached at ${zipPath}`,
      )
      return zipPath
    }
  } else if (await pathExists(cachePath)) {
    const hasContent = await cacheDirHasPluginContent(cachePath)
    if (
      hasContent &&
      (await cacheMatchesDeclaredPaths(cachePath, entry, pluginId))
    ) {
      await removeOrphanedMarker(cachePath)
      logForDebugging(
        `Plugin ${pluginId} version ${version} already cached at ${cachePath}`,
      )
      return cachePath
    }
    if (hasContent) {
      const sourceDir =
        entry && typeof entry.source === 'string' && marketplaceDir
          ? validatePathWithinBase(marketplaceDir, entry.source)
          : sourcePath
      if (!(await cacheMatchesDeclaredPaths(sourceDir, entry, pluginId))) {
        logForDebugging(
          `Source for ${pluginId} at ${sourceDir} is also missing ` +
            'entry-declared component paths — catalog bug, not stale ' +
            'cache; keeping cache to avoid a re-copy loop',
        )
        return cachePath
      }
      let inUse = false
      try {
        inUse = await hasLiveInUseMarker(cachePath, { excludeSelf: true })
      } catch {
        inUse = true
      }
      if (inUse) {
        logForDebugging(
          `Stale cache for ${pluginId} at ${cachePath} is in use by another session; deferring refresh until it exits`,
        )
        return cachePath
      }
    }
    // Nothing but installed dependencies or the orphan marker, or declared
    // component paths are missing: remove the directory so it is recreated
    logForDebugging(
      `Removing incomplete or stale cache directory for ${pluginId} at ${cachePath}`,
    )
    await rm(cachePath, { recursive: true, force: true })
  }

  // Seed cache hit — return seed path in place (read-only, no copy).
  // Callers handle both directory and .zip paths; this returns a directory.
  const seedPath = await probeSeedCache(pluginId, version)
  if (seedPath) {
    logForDebugging(
      `Using seed cache for ${pluginId}@${version} at ${seedPath}`,
    )
    return seedPath
  }

  // Create parent directories
  await getFsImplementation().mkdir(dirname(cachePath))

  // For local plugins: copy entry.source directory (the single source of truth)
  // For remote plugins: marketplaceDir is undefined, fall back to copying sourcePath
  if (entry && typeof entry.source === 'string' && marketplaceDir) {
    const sourceDir = validatePathWithinBase(marketplaceDir, entry.source)

    logForDebugging(
      `Copying source directory ${entry.source} for plugin ${pluginId}`,
    )
    try {
      // Links to files elsewhere in the marketplace are kept
      await copyDir(sourceDir, cachePath, sourceDir, cachePath, marketplaceDir)
    } catch (e: unknown) {
      // Only remap ENOENT from the top-level sourceDir itself — nested ENOENTs
      // from recursive copyDir (broken symlinks, raced deletes) should preserve
      // their original path in the error.
      if (isENOENT(e) && getErrnoPath(e) === sourceDir) {
        throw new Error(
          `Plugin source directory not found: ${sourceDir} (from entry.source: ${entry.source})`,
        )
      }
      throw e
    }
  } else {
    // Fallback for remote plugins (already downloaded) or plugins without entry.source
    logForDebugging(
      `Copying plugin ${pluginId} to versioned cache (fallback to full copy)`,
    )
    await copyDir(sourcePath, cachePath)
  }

  // Remove .git directory from cache if present
  const gitPath = join(cachePath, '.git')
  await rm(gitPath, { recursive: true, force: true })

  // Validate that cache has content - if empty, throw so fallback can be used
  const cacheEntries = await readdir(cachePath)
  if (cacheEntries.length === 0) {
    throw new Error(
      `Failed to copy plugin ${pluginId} to versioned cache: destination is empty after copy`,
    )
  }

  // Install npm dependencies (failures are logged, not thrown)
  const depsResult = await installPluginDependencies(cachePath)
  if (depsResult.error) {
    logForDebugging(
      `Plugin dependency install warning for ${pluginId}: ${depsResult.error}`,
      { level: 'warn' },
    )
  }

  // Zip cache mode: convert directory to ZIP and remove the directory
  if (zipCacheMode) {
    await convertDirectoryToZipInPlace(cachePath, zipPath)
    logForDebugging(
      `Successfully cached plugin ${pluginId} as ZIP at ${zipPath}`,
    )
    return zipPath
  }

  logForDebugging(`Successfully cached plugin ${pluginId} at ${cachePath}`)
  return cachePath
}

/**
 * Validate a git URL using Node.js URL parsing
 */
function validateGitUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (!['https:', 'http:', 'file:'].includes(parsed.protocol)) {
      if (!/^git@[a-zA-Z0-9.-]+:/.test(url)) {
        throw new Error(
          `Invalid git URL protocol: ${parsed.protocol}. Only HTTPS, HTTP, file:// and SSH (git@) URLs are supported.`,
        )
      }
    }
    return url
  } catch {
    if (/^git@[a-zA-Z0-9.-]+:/.test(url)) {
      return url
    }
    throw new Error(`Invalid git URL: ${url}`)
  }
}

/**
 * Install a plugin from npm using a global cache (exported for testing)
 */
export async function installFromNpm(
  packageName: string,
  targetPath: string,
  options: { registry?: string; version?: string } = {},
): Promise<void> {
  const npmCachePath = join(getPluginsDirectory(), 'npm-cache')

  await getFsImplementation().mkdir(npmCachePath)

  const packageSpec = `${packageName}@${options.version ?? 'latest'}`
  const packagePath = join(npmCachePath, 'node_modules', packageName)
  let cachedVersion: string | undefined
  try {
    const packageJson = jsonParse(
      await readFile(join(packagePath, 'package.json'), 'utf8'),
    )
    if (typeof packageJson.version === 'string') {
      cachedVersion = packageJson.version
    }
  } catch {}

  // Only a pinned version that is already cached skips npm install
  const isCacheHit = options.version && options.version === cachedVersion
  if (!isCacheHit) {
    logForDebugging(`Installing npm package ${packageSpec} to cache`)
    const args = [
      'install',
      packageSpec,
      '--prefix',
      npmCachePath,
      '--no-fund',
      '--no-audit',
      '--no-progress',
      '--loglevel=error',
    ]
    if (options.registry) {
      args.push('--registry', options.registry)
    }
    const result = await execFileNoThrow('npm', args, { useCwd: false })

    if (result.code !== 0) {
      throw new Error(`Failed to install npm package: ${result.stderr}`)
    }
  } else {
    logForDebugging(
      `npm cache hit for ${packageName}@${cachedVersion} (pinned, matches requested)`,
    )
  }

  await copyDir(packagePath, targetPath)
  logForDebugging(
    `Copied npm package ${packageName} from cache to ${targetPath}`,
  )
}

/**
 * Clone a git repository (exported for testing)
 *
 * @param gitUrl - The git URL to clone
 * @param targetPath - Where to clone the repository
 * @param ref - Optional branch or tag to checkout
 * @param sha - Optional specific commit SHA to checkout
 */
export async function gitClone(
  gitUrl: string,
  targetPath: string,
  ref?: string,
  sha?: string,
): Promise<void> {
  if (sha?.startsWith('-')) {
    throw new Error(`Invalid sha "${sha}": cannot start with "-"`)
  }
  if (ref?.startsWith('-')) {
    throw new Error(`Invalid ref "${ref}": cannot start with "-"`)
  }

  // Use --recurse-submodules to initialize submodules
  // Always start with shallow clone for efficiency
  const args = [
    ...GIT_SSH_BATCH_MODE_ARGS,
    'clone',
    '--depth',
    '1',
    '--recurse-submodules',
    '--shallow-submodules',
  ]

  // Add --branch flag for specific ref (works for both branches and tags). With
  // a pinned sha the clone does not name the ref, which may be gone upstream
  if (ref && !sha) {
    args.push('--branch', ref)
  }

  // If sha is specified, use --no-checkout since we'll checkout the SHA separately
  if (sha) {
    args.push('--no-checkout')
  }

  args.push('--', gitUrl, targetPath)

  // Never let git prompt (credentials, askpass, stdin)
  const env = { ...process.env, ...GIT_NO_PROMPT_ENV }
  const cloneStarted = performance.now()
  const cloneResult = await execFileNoThrow(gitExe(), args, {
    useCwd: true,
    env,
    stdin: 'ignore',
  })

  if (cloneResult.code !== 0) {
    logPluginFetch(
      'plugin_clone',
      gitUrl,
      'failure',
      performance.now() - cloneStarted,
      classifyFetchError(cloneResult.stderr),
    )
    throw new Error(`Failed to clone repository: ${cloneResult.stderr}`)
  }

  // If sha is specified, fetch and checkout that specific commit
  if (sha) {
    // Try shallow fetch of the specific SHA first (most efficient)
    const shallowFetchResult = await execFileNoThrowWithCwd(
      gitExe(),
      [...GIT_SSH_BATCH_MODE_ARGS, 'fetch', '--depth', '1', 'origin', sha],
      { cwd: targetPath, env, stdin: 'ignore' },
    )

    if (shallowFetchResult.code !== 0) {
      // Some servers don't support fetching arbitrary SHAs
      // Fall back to unshallow fetch to get full history
      logForDebugging(
        `Shallow fetch of SHA ${sha} failed, falling back to unshallow fetch`,
      )
      const unshallowResult = await execFileNoThrowWithCwd(
        gitExe(),
        [
          ...GIT_SSH_BATCH_MODE_ARGS,
          'fetch',
          '--unshallow',
          ...(ref ? ['origin', ref] : []),
        ],
        { cwd: targetPath, env, stdin: 'ignore' },
      )

      if (unshallowResult.code !== 0) {
        logPluginFetch(
          'plugin_clone',
          gitUrl,
          'failure',
          performance.now() - cloneStarted,
          classifyFetchError(unshallowResult.stderr),
        )
        throw new Error(
          `Failed to fetch commit ${sha}: ${unshallowResult.stderr}`,
        )
      }
    }

    // Checkout the specific commit
    const checkoutResult = await execFileNoThrowWithCwd(
      gitExe(),
      ['checkout', sha],
      { cwd: targetPath, env, stdin: 'ignore' },
    )

    if (checkoutResult.code !== 0) {
      logPluginFetch(
        'plugin_clone',
        gitUrl,
        'failure',
        performance.now() - cloneStarted,
        classifyFetchError(checkoutResult.stderr),
      )
      throw new Error(
        `Failed to checkout commit ${sha}: ${checkoutResult.stderr}`,
      )
    }
  }

  // Fire success only after ALL network ops (clone + optional SHA fetch)
  // complete — same telemetry-scope discipline as mcpb and marketplace_url.
  logPluginFetch(
    'plugin_clone',
    gitUrl,
    'success',
    performance.now() - cloneStarted,
  )
}

/**
 * Install a plugin from a git URL
 */
async function installFromGit(
  gitUrl: string,
  targetPath: string,
  ref?: string,
  sha?: string,
): Promise<void> {
  const safeUrl = validateGitUrl(gitUrl)
  await gitClone(safeUrl, targetPath, ref, sha)
  const refMessage = ref ? ` (ref: ${ref})` : ''
  logForDebugging(
    `Cloned repository from ${safeUrl}${refMessage} to ${targetPath}`,
  )
}

/**
 * Install a plugin from GitHub
 */
async function installFromGitHub(
  repo: string,
  targetPath: string,
  ref?: string,
  sha?: string,
): Promise<void> {
  if (!/^[a-zA-Z0-9-_.]+\/[a-zA-Z0-9-_.]+$/.test(repo)) {
    throw new Error(
      `Invalid GitHub repository format: ${repo}. Expected format: owner/repo`,
    )
  }
  // Use HTTPS for CCR (no SSH keys) or on request, SSH otherwise
  const gitUrl = prefersHttpsForGitHub()
    ? `https://github.com/${repo}.git`
    : `git@github.com:${repo}.git`
  return installFromGit(gitUrl, targetPath, ref, sha)
}

/**
 * Resolve a git-subdir `url` field to a clonable git URL.
 * Accepts GitHub owner/repo shorthand (converted to ssh or https depending on
 * CLAUDE_CODE_REMOTE and CLAUDE_CODE_PLUGIN_PREFER_HTTPS) or any URL that
 * passes validateGitUrl (https, http, file, git@ ssh).
 */
function resolveGitSubdirUrl(url: string): string {
  if (/^[a-zA-Z0-9-_.]+\/[a-zA-Z0-9-_.]+$/.test(url)) {
    return prefersHttpsForGitHub()
      ? `https://github.com/${url}.git`
      : `git@github.com:${url}.git`
  }
  return validateGitUrl(url)
}

/**
 * Install a plugin from a subdirectory of a git repository (exported for
 * testing).
 *
 * Uses partial clone (--filter=tree:0) + sparse-checkout so only the tree
 * objects along the path and the blobs under it are downloaded. For large
 * monorepos this is dramatically cheaper than a full clone — the tree objects
 * for a million-file repo can be hundreds of MB, all avoided here.
 *
 * Sequence:
 * 1. clone --depth 1 --filter=tree:0 --no-checkout [--branch ref, without sha]
 * 2. sparse-checkout set --cone -- <path>
 * 3. If sha: fetch --depth 1 origin <sha> (fallback: --unshallow [origin ref]),
 *    then checkout <sha>. The partial-clone filter is stored in remote config so
 *    subsequent fetches respect it; --unshallow gets all commits but trees
 *    and blobs remain lazy.
 *    If no sha: checkout HEAD (points to ref if --branch was used).
 * 4. Move <cloneDir>/<path> to targetPath and discard the clone.
 *
 * The clone is ephemeral — it goes into a sibling temp directory and is
 * removed after the subdir is extracted. targetPath ends up containing only
 * the plugin files with no .git directory.
 */
export async function installFromGitSubdir(
  url: string,
  targetPath: string,
  subdirPath: string,
  ref?: string,
  sha?: string,
): Promise<string | undefined> {
  if (!(await checkGitAvailable())) {
    throw new Error(
      'git-subdir plugin source requires git to be installed and on PATH. ' +
        'Install git (version 2.25 or later for sparse-checkout cone mode) and try again.',
    )
  }
  if (sha?.startsWith('-')) {
    throw new Error(`Invalid sha "${sha}": cannot start with "-"`)
  }
  if (ref?.startsWith('-')) {
    throw new Error(`Invalid ref "${ref}": cannot start with "-"`)
  }

  const gitUrl = resolveGitSubdirUrl(url)
  // Clone into a sibling temp dir (same filesystem → rename works, no EXDEV).
  const cloneDir = `${targetPath}.clone`

  const cloneArgs = [
    ...GIT_SSH_BATCH_MODE_ARGS,
    'clone',
    '--depth',
    '1',
    '--filter=tree:0',
    '--no-checkout',
  ]
  if (ref && !sha) {
    cloneArgs.push('--branch', ref)
  }
  cloneArgs.push('--', gitUrl, cloneDir)

  // Never let git prompt (credentials, askpass, stdin)
  const env = { ...process.env, ...GIT_NO_PROMPT_ENV }
  const cloneResult = await execFileNoThrow(gitExe(), cloneArgs, {
    useCwd: true,
    env,
    stdin: 'ignore',
  })
  if (cloneResult.code !== 0) {
    throw new Error(
      `Failed to clone repository for git-subdir source: ${cloneResult.stderr}`,
    )
  }

  try {
    const sparseResult = await execFileNoThrowWithCwd(
      gitExe(),
      ['sparse-checkout', 'set', '--cone', '--', subdirPath],
      { cwd: cloneDir, env, stdin: 'ignore' },
    )
    if (sparseResult.code !== 0) {
      throw new Error(
        `git sparse-checkout set failed (git >= 2.25 required for cone mode): ${sparseResult.stderr}`,
      )
    }

    // Capture the resolved commit SHA before discarding the clone. The
    // extracted subdir has no .git, so the caller can't rev-parse it later.
    // If the source specified a full 40-char sha we already know it; otherwise
    // read HEAD (which points to ref's tip after --branch, or the remote
    // default branch if no ref was given).
    let resolvedSha: string | undefined

    if (sha) {
      const fetchSha = await execFileNoThrowWithCwd(
        gitExe(),
        [...GIT_SSH_BATCH_MODE_ARGS, 'fetch', '--depth', '1', 'origin', sha],
        { cwd: cloneDir, env, stdin: 'ignore' },
      )
      if (fetchSha.code !== 0) {
        logForDebugging(
          `Shallow fetch of SHA ${sha} failed for git-subdir, falling back to unshallow fetch`,
        )
        const unshallow = await execFileNoThrowWithCwd(
          gitExe(),
          [
            ...GIT_SSH_BATCH_MODE_ARGS,
            'fetch',
            '--unshallow',
            ...(ref ? ['origin', ref] : []),
          ],
          { cwd: cloneDir, env, stdin: 'ignore' },
        )
        if (unshallow.code !== 0) {
          throw new Error(`Failed to fetch commit ${sha}: ${unshallow.stderr}`)
        }
      }
      const checkout = await execFileNoThrowWithCwd(
        gitExe(),
        [...GIT_SSH_BATCH_MODE_ARGS, 'checkout', sha],
        { cwd: cloneDir, env, stdin: 'ignore' },
      )
      if (checkout.code !== 0) {
        throw new Error(`Failed to checkout commit ${sha}: ${checkout.stderr}`)
      }
      resolvedSha = sha
    } else {
      // checkout HEAD materializes the working tree (this is where blobs are
      // lazy-fetched — the slow, network-bound step). It doesn't move HEAD;
      // --branch at clone time already positioned it. rev-parse HEAD is a
      // purely read-only ref lookup (no index lock), so it runs safely in
      // parallel with checkout and we avoid waiting on the network for it.
      const [checkout, revParse] = await Promise.all([
        execFileNoThrowWithCwd(
          gitExe(),
          [...GIT_SSH_BATCH_MODE_ARGS, 'checkout', 'HEAD'],
          { cwd: cloneDir, env, stdin: 'ignore' },
        ),
        execFileNoThrowWithCwd(gitExe(), ['rev-parse', 'HEAD'], {
          cwd: cloneDir,
          env,
          stdin: 'ignore',
        }),
      ])
      if (checkout.code !== 0) {
        throw new Error(
          `git checkout after sparse-checkout failed: ${checkout.stderr}`,
        )
      }
      if (revParse.code === 0) {
        resolvedSha = revParse.stdout.trim()
      }
    }

    // Path traversal guard: resolve+verify the subdir stays inside cloneDir
    // before moving it out. rename ENOENT is wrapped with a friendlier
    // message that references the source path, not internal temp dirs.
    const resolvedSubdir = validatePathWithinBase(cloneDir, subdirPath)
    try {
      await rename(resolvedSubdir, targetPath)
    } catch (e: unknown) {
      if (isENOENT(e)) {
        throw new Error(
          `Subdirectory '${subdirPath}' not found in repository ${gitUrl}${ref ? ` (ref: ${ref})` : ''}. ` +
            'Check that the path is correct and exists at the specified ref/sha.',
        )
      }
      throw e
    }

    const refMsg = ref ? ` ref=${ref}` : ''
    const shaMsg = resolvedSha ? ` sha=${resolvedSha}` : ''
    logForDebugging(
      `Extracted subdir ${subdirPath} from ${gitUrl}${refMsg}${shaMsg} to ${targetPath}`,
    )
    return resolvedSha
  } finally {
    await rm(cloneDir, { recursive: true, force: true })
  }
}

/**
 * Install a plugin from a local path
 */
async function installFromLocal(
  sourcePath: string,
  targetPath: string,
  containmentRoot?: string,
): Promise<void> {
  if (!(await pathExists(sourcePath))) {
    throw new Error(`Source path does not exist: ${sourcePath}`)
  }

  if (containmentRoot) {
    await copyDir(
      sourcePath,
      targetPath,
      sourcePath,
      targetPath,
      containmentRoot,
    )
  } else {
    await copyDir(sourcePath, targetPath)
  }

  const gitPath = join(targetPath, '.git')
  await rm(gitPath, { recursive: true, force: true })
}

/**
 * Generate a temporary cache name for a plugin
 */
export function generateTemporaryCacheNameForPlugin(
  source: PluginSource,
): string {
  const timestamp = Date.now()
  const random = Math.random().toString(36).substring(2, 8)

  let prefix: string

  if (typeof source === 'string') {
    prefix = 'local'
  } else {
    switch (source.source) {
      case 'npm':
        prefix = 'npm'
        break
      case 'github':
        prefix = 'github'
        break
      case 'url':
        prefix = 'git'
        break
      case 'git-subdir':
        prefix = 'subdir'
        break
      default:
        prefix = 'unknown'
    }
  }

  return `temp_${prefix}_${timestamp}_${random}`
}

/**
 * Cache a plugin from an external source
 */
export async function cachePlugin(
  source: PluginSource,
  options?: {
    manifest?: PluginManifest
    /** For a local path: how far its symlinks may lead */
    containmentRoot?: string
  },
): Promise<{
  path: string
  manifest: PluginManifest
  gitCommitSha?: string
  depConstraints?: Map<string, PluginDependencyConstraint>
}> {
  const cachePath = getPluginCachePath()

  await getFsImplementation().mkdir(cachePath)

  const tempName = generateTemporaryCacheNameForPlugin(source)
  const tempPath = join(cachePath, tempName)

  let shouldCleanup = false
  let gitCommitSha: string | undefined

  try {
    logForDebugging(
      `Caching plugin from source: ${jsonStringify(source)} to temporary path ${tempPath}`,
    )

    shouldCleanup = true

    if (typeof source === 'string') {
      await installFromLocal(source, tempPath, options?.containmentRoot)
    } else {
      switch (source.source) {
        case 'npm':
          await installFromNpm(source.package, tempPath, {
            registry: source.registry,
            version: source.version,
          })
          break
        case 'github':
          await installFromGitHub(source.repo, tempPath, source.ref, source.sha)
          break
        case 'url':
          await installFromGit(source.url, tempPath, source.ref, source.sha)
          break
        case 'git-subdir':
          gitCommitSha = await installFromGitSubdir(
            source.url,
            tempPath,
            source.path,
            source.ref,
            source.sha,
          )
          break
        default:
          throw new Error(
            'This plugin uses a source type your Claude Code version does not support. Update Claude Code and try again.',
          )
      }
    }
  } catch (error) {
    if (shouldCleanup && (await pathExists(tempPath))) {
      logForDebugging(`Cleaning up failed installation at ${tempPath}`)
      try {
        await rm(tempPath, { recursive: true, force: true })
      } catch (cleanupError) {
        logForDebugging(`Failed to clean up installation: ${cleanupError}`, {
          level: 'error',
        })
      }
    }
    throw error
  }

  const sourceDescription = typeof source === 'string' ? source : source.source
  // Standard manifest candidates first, then the legacy root-level plugin.json
  const {
    manifest: loadedManifest,
    manifestPath,
    depConstraints,
  } = await loadPluginManifest(tempPath, tempName, sourceDescription, [
    join(tempPath, 'plugin.json'),
  ])
  const manifest: PluginManifest =
    manifestPath !== null
      ? loadedManifest
      : options?.manifest || {
          name: tempName,
          description: `Plugin cached from ${sourceDescription}`,
        }

  logForDebugging(`Successfully cached plugin ${manifest.name} to ${tempPath}`)

  return {
    path: tempPath,
    manifest,
    ...(gitCommitSha && { gitCommitSha }),
    ...(depConstraints && { depConstraints }),
  }
}

/**
 * Loads and validates a plugin manifest from a JSON file.
 *
 * The manifest provides metadata about the plugin including name, version,
 * description, author, and other optional fields. If no manifest exists,
 * a minimal one is created to allow the plugin to function.
 *
 * Example plugin.json:
 * ```json
 * {
 *   "name": "code-assistant",
 *   "version": "1.2.0",
 *   "description": "AI-powered code assistance tools",
 *   "author": {
 *     "name": "John Doe",
 *     "email": "john@example.com"
 *   },
 *   "keywords": ["coding", "ai", "assistant"],
 *   "homepage": "https://example.com/code-assistant",
 *   "hooks": "./custom-hooks.json",
 *   "commands": ["./extra-commands/*.md"]
 * }
 * ```
 */

/**
 * Loads and validates a plugin manifest from a JSON file.
 *
 * The manifest provides metadata about the plugin including name, version,
 * description, author, and other optional fields. If no manifest exists,
 * a minimal one is created to allow the plugin to function.
 *
 * Unknown keys in the manifest are silently stripped (PluginManifestSchema
 * uses zod's default strip behavior, not .strict()). Type mismatches and
 * other validation errors still fail.
 *
 * Candidates are tried in order: <pluginDir>/.claude-plugin/plugin.json, then
 * `extraManifestPaths`. The first existing candidate is used.
 *
 * Behavior:
 * - Missing candidate (ENOENT / ENOTDIR): Tries the next one
 * - No candidate exists: Creates default with provided name and source
 * - Other read error: Throws error with read details
 * - Invalid JSON: Throws error with parse details
 * - Schema validation failure: Throws error with validation details
 *
 * @param pluginDir - Plugin directory to look up manifest candidates in
 * @param pluginName - Name to use in default manifest (e.g., "my-plugin")
 * @param source - Source description for default manifest (e.g., "git:repo" or ".claude-plugin/name")
 * @param extraManifestPaths - Additional manifest paths tried after the standard candidates
 * @returns The manifest (loaded or default), the path it was loaded from
 *   (null for the default), and dependency constraints from the raw manifest
 * @throws Error if a manifest exists but is unreadable or invalid (corrupt JSON or schema validation failure)
 */
export async function loadPluginManifest(
  pluginDir: string,
  pluginName: string,
  source: string,
  extraManifestPaths: string[] = [],
): Promise<{
  manifest: PluginManifest
  manifestPath: string | null
  depConstraints: Map<string, PluginDependencyConstraint> | undefined
}> {
  const candidates = [
    join(pluginDir, '.claude-plugin', 'plugin.json'),
    ...extraManifestPaths,
  ]
  for (const manifestPath of candidates) {
    let content: string
    try {
      content = await readFile(manifestPath, { encoding: 'utf-8' })
    } catch (error) {
      if (isENOENT(error) || getErrnoCode(error) === 'ENOTDIR') continue

      const errorMsg = errorMessage(error)
      logFeatureBad('plugin_load_manifest', 'plugin_load_manifest_read_failed')
      logForDebugging(
        `Plugin ${pluginName}: failed to read manifest file at ${manifestPath}. Read error: ${errorMsg}`,
        { level: 'error' },
      )
      throw new Error(
        `Plugin ${pluginName}: failed to read manifest file at ${manifestPath}.\n\nRead error: ${errorMsg}`,
      )
    }

    // Parse the manifest JSON file
    let parsedJson: unknown
    try {
      parsedJson = jsonParse(content)
    } catch (error) {
      const errorMsg = errorMessage(error)

      logFeatureBad('plugin_load_manifest', 'plugin_load_manifest_json_invalid')
      logForDebugging(
        `Plugin ${pluginName} has a corrupt manifest file at ${manifestPath}. Parse error: ${errorMsg}`,
        { level: 'error' },
      )

      throw new Error(
        `Plugin ${pluginName} has a corrupt manifest file at ${manifestPath}.\n\nJSON parse error: ${errorMsg}`,
      )
    }

    // Validate against the PluginManifest schema
    const result = PluginManifestSchema().safeParse(parsedJson)

    if (result.success) {
      // Valid manifest - return the validated data
      logFeatureOk('plugin_load_manifest')
      return {
        manifest: result.data,
        manifestPath,
        depConstraints: parseDependencyConstraints(parsedJson),
      }
    }

    // Schema validation failed but JSON was valid
    const errors = result.error.issues
      .map(err =>
        err.path.length > 0
          ? `${err.path.join('.')}: ${err.message}`
          : err.message,
      )
      .join(', ')

    logFeatureBad('plugin_load_manifest', 'plugin_load_manifest_schema_invalid')
    logForDebugging(
      `Plugin ${pluginName} has an invalid manifest file at ${manifestPath}. Validation errors: ${errors}`,
      { level: 'error' },
    )

    throw new Error(
      `Plugin ${pluginName} has an invalid manifest file at ${manifestPath}.\n\nValidation errors: ${errors}`,
    )
  }

  // No manifest: create a minimal one to allow the plugin to function
  logFeatureOk('plugin_load_manifest')
  return {
    manifest: {
      name: pluginName,
      description: `Plugin from ${source}`,
    },
    manifestPath: null,
    depConstraints: undefined,
  }
}

/**
 * Loads and validates plugin hooks configuration from a JSON file.
 * IMPORTANT: Only call this when the hooks file is expected to exist.
 *
 * @param hooksConfigPath - Full path to the hooks.json file
 * @param pluginName - Plugin name for error messages
 * @returns Validated HooksSettings
 * @throws Error if file doesn't exist or is invalid
 */
async function loadPluginHooks(
  hooksConfigPath: string,
  pluginName: string,
): Promise<HooksSettings> {
  if (!(await pathExists(hooksConfigPath))) {
    throw new Error(
      `Hooks file not found at ${hooksConfigPath} for plugin ${pluginName}. If the manifest declares hooks, the file must exist.`,
    )
  }

  const content = await readFile(hooksConfigPath, { encoding: 'utf-8' })
  const rawHooksConfig = jsonParse(content)

  // The hooks.json file has a wrapper structure with description and hooks
  // Use PluginHooksSchema to validate and extract the hooks property
  const validatedPluginHooks = PluginHooksSchema().parse(rawHooksConfig)

  return validatedPluginHooks.hooks as HooksSettings
}

/**
 * Load a plugin's monitors. manifest.experimental.monitors (or the top-level
 * manifest.monitors) may be an inline array, or a path (relative to the plugin
 * root) to a JSON file with the array; when omitted, monitors/monitors.json is
 * read if present. Path traversal and
 * load failures are recorded in `errors` and yield undefined.
 */
async function loadPluginMonitors(
  pluginPath: string,
  manifest: PluginManifest,
  source: string,
  errors: PluginError[],
): Promise<PluginMonitor[] | undefined> {
  const monitors = manifest.experimental?.monitors ?? manifest.monitors
  let monitorsPath: string | undefined
  if (monitors === undefined) {
    const defaultPath = join(pluginPath, 'monitors', 'monitors.json')
    if (await pathExists(defaultPath)) monitorsPath = defaultPath
  } else if (typeof monitors === 'string') {
    const resolved = resolveContainedPluginPath(pluginPath, monitors)
    if (resolved === null) {
      errors.push({
        type: 'path-traversal',
        source,
        plugin: manifest.name,
        path: monitors,
        component: 'monitors',
      })
      return undefined
    }
    monitorsPath = resolved
  } else {
    return monitors
  }
  if (monitorsPath === undefined) return undefined

  try {
    const content = await readFile(monitorsPath, { encoding: 'utf-8' })
    return PluginMonitorsSchema().parse(jsonParse(content))
  } catch (error) {
    const errorMsg = errorMessage(error)
    logForDebugging(
      `Failed to load monitors for ${manifest.name} from ${monitorsPath}: ${errorMsg}`,
      { level: 'error' },
    )
    errors.push({
      type: 'component-load-failed',
      source,
      plugin: manifest.name,
      component: 'monitors',
      path: monitorsPath,
      reason: errorMsg,
    })
    return undefined
  }
}

/**
 * Resolve a manifest-relative path inside the plugin root. Returns null when
 * the result escapes the plugin directory (relative path starts with "..", or
 * is absolute); otherwise the resolved absolute path, the root included.
 */
export function resolveContainedPluginPath(
  pluginPath: string,
  relPath: string,
): string | null {
  const root = resolve(pluginPath)
  const fullPath = resolve(root, relPath)
  const rel = relative(root, fullPath)
  if (rel.startsWith('..') || resolve(rel) === rel) return null
  return fullPath
}

/**
 * Validate a list of plugin component relative paths by checking existence in parallel.
 *
 * This helper parallelizes the pathExists checks (the expensive async part) while
 * preserving deterministic error/log ordering by iterating results sequentially.
 *
 * Introduced to fix a perf regression from the sync→async fs migration: sequential
 * `for { await pathExists }` loops add ~1-5ms of event-loop overhead per iteration.
 * With many plugins × several component types, this compounds to hundreds of ms.
 *
 * @param relPaths - Relative paths from the manifest/marketplace entry to validate
 * @param pluginPath - Plugin root directory to resolve relative paths against
 * @param pluginName - Plugin name for error messages
 * @param source - Source identifier for PluginError records
 * @param component - Which component these paths belong to (for error records)
 * @param componentLabel - Human-readable label for log messages (e.g. "Agent", "Skill")
 * @param contextLabel - Where the path came from, for log messages
 *   (e.g. "specified in manifest but", "from marketplace entry")
 * @param errors - Error array to push path-not-found / path-traversal
 *   errors into (mutated)
 * @param expectDirectory - Also reject files, as component-load-failed
 * @returns Array of full paths that exist on disk, in original order
 */
async function validatePluginPaths(
  relPaths: string[],
  pluginPath: string,
  pluginName: string,
  source: string,
  component: PluginComponent,
  componentLabel: string,
  contextLabel: string,
  errors: PluginError[],
  expectDirectory = false,
): Promise<string[]> {
  // Parallelize the async stat checks
  const checks = await Promise.all(
    relPaths.map(async relPath => {
      const fullPath = resolveContainedPluginPath(pluginPath, relPath)
      if (fullPath === null) {
        return { relPath, fullPath: null, exists: false, isDirectory: false }
      }
      try {
        const stats = await stat(fullPath)
        return {
          relPath,
          fullPath,
          exists: true,
          isDirectory: stats.isDirectory(),
        }
      } catch {
        return { relPath, fullPath, exists: false, isDirectory: false }
      }
    }),
  )
  // Process results in original order to keep error/log ordering deterministic
  const validPaths: string[] = []
  for (const { relPath, fullPath, exists, isDirectory } of checks) {
    if (fullPath === null) {
      logForDebugging(
        `${componentLabel} path ${relPath} ${contextLabel} escapes plugin directory for ${pluginName}`,
        { level: 'error' },
      )
      errors.push({
        type: 'path-traversal',
        source,
        plugin: pluginName,
        path: relPath,
        component,
      })
      continue
    }
    if (!exists) {
      logForDebugging(
        `${componentLabel} path ${relPath} ${contextLabel} not found at ${fullPath} for ${pluginName}`,
        { level: 'error' },
      )
      errors.push({
        type: 'path-not-found',
        source,
        plugin: pluginName,
        path: fullPath,
        component,
      })
    } else if (expectDirectory && !isDirectory) {
      const parentDir = dirname(relPath)
      const parentHint =
        component === 'skills' &&
        basename(relPath).toLowerCase() === 'skill.md' &&
        parentDir !== '.'
          ? ` — point to the parent directory '${parentDir}' instead`
          : ''
      const reason =
        component === 'skills'
          ? `path is a file; skills entries must be directories containing SKILL.md${parentHint}`
          : 'path is a file; expected a directory'
      logForDebugging(
        `${componentLabel} path ${relPath} ${contextLabel} is a file, not a directory, for ${pluginName}`,
        { level: 'error' },
      )
      errors.push({
        type: 'component-load-failed',
        source,
        plugin: pluginName,
        path: relPath,
        component,
        reason,
      })
    } else {
      validPaths.push(fullPath)
    }
  }
  return validPaths
}

/**
 * Whether any path a manifest component field declares (a string, strings in an
 * array, or the `source` of object values) lies in `defaultDir`, the directory
 * itself included. Paths escaping the plugin root are ignored.
 */
function declaresPathInDirectory(
  declared: unknown,
  pluginPath: string,
  defaultDir: string,
): boolean {
  const paths: string[] = []
  if (typeof declared === 'string') {
    paths.push(declared)
  } else if (Array.isArray(declared)) {
    for (const entry of declared) {
      if (typeof entry === 'string') paths.push(entry)
    }
  } else if (declared && typeof declared === 'object') {
    for (const value of Object.values(declared)) {
      if (
        value &&
        typeof value === 'object' &&
        'source' in value &&
        typeof value.source === 'string'
      ) {
        paths.push(value.source)
      }
    }
  }
  const prefix = defaultDir + sep
  return paths.some(relPath => {
    const fullPath = resolveContainedPluginPath(pluginPath, relPath)
    return fullPath !== null && (fullPath + sep).startsWith(prefix)
  })
}

/**
 * Creates a LoadedPlugin object from a plugin directory path.
 *
 * This is the central function that assembles a complete plugin representation
 * by scanning the plugin directory structure and loading all components.
 * It handles both fully-featured plugins with manifests and minimal plugins
 * with just commands or agents directories.
 *
 * Directory structure it looks for:
 * ```
 * plugin-directory/
 * ├── plugin.json          # Optional: Plugin manifest
 * ├── commands/            # Optional: Custom slash commands
 * │   ├── build.md         # /build command
 * │   └── test.md          # /test command
 * ├── agents/              # Optional: Custom AI agents
 * │   ├── reviewer.md      # Code review agent
 * │   └── optimizer.md     # Performance optimization agent
 * └── hooks/               # Optional: Hook configurations
 *     └── hooks.json       # Hook definitions
 * ```
 *
 * Component detection:
 * - Manifest: Loaded from plugin.json if present, otherwise creates default
 * - Commands: Sets commandsPath if commands/ directory exists
 * - Agents: Sets agentsPath if agents/ directory exists
 * - Hooks: Loads from hooks/hooks.json if present
 *
 * The function is tolerant of missing components - a plugin can have
 * any combination of the above directories/files. Missing component files
 * are reported as errors but don't prevent plugin loading.
 *
 * @param pluginPath - Absolute path to the plugin directory
 * @param source - Source identifier (e.g., "git:repo", ".claude-plugin/my-plugin")
 * @param enabled - Initial enabled state (may be overridden by settings)
 * @param fallbackName - Name to use if manifest doesn't specify one
 * @param strict - When true, adds errors for duplicate hook files (default: true)
 * @returns Object containing the LoadedPlugin and any errors and warnings encountered
 */
export async function createPluginFromPath(
  pluginPath: string,
  source: string,
  enabled: boolean,
  fallbackName: string,
  strict = true,
): Promise<{
  plugin: LoadedPlugin
  errors: PluginError[]
  warnings: PluginWarning[]
  hasManifest: boolean
}> {
  const errors: PluginError[] = []
  const warnings: PluginWarning[] = []

  // Step 1: Load or create the plugin manifest
  // This provides metadata about the plugin (name, version, etc.)
  const { manifest, manifestPath, depConstraints } = await loadPluginManifest(
    pluginPath,
    fallbackName,
    source,
  )

  // Step 2: Create the base plugin object
  // Start with required fields from manifest and parameters
  const plugin: LoadedPlugin = {
    name: manifest.name, // Use name from manifest (or fallback)
    manifest, // Store full manifest for later use
    path: pluginPath, // Absolute path to plugin directory
    source, // Source identifier (e.g., "git:repo" or ".claude-plugin/name")
    repository: source, // For backward compatibility with Plugin Repository
    enabled, // Current enabled state
    depConstraints,
  }

  // Step 3: Auto-detect optional directories in parallel
  const [
    commandsDirExists,
    agentsDirExists,
    skillsDirExists,
    outputStylesDirExists,
    themesDirExists,
    _unusedDirExists,
  ] = await Promise.all([
    pathExists(join(pluginPath, 'commands')),
    pathExists(join(pluginPath, 'agents')),
    pathExists(join(pluginPath, 'skills')),
    pathExists(join(pluginPath, 'output-styles')),
    pathExists(join(pluginPath, 'themes')),
    // A probe that is always false; what it looked for is not visible
    false,
  ])

  // Report default component directories that the manifest declarations shadow
  const { marketplace } = parsePluginIdentifier(source)
  for (const [key, dirExists, component, dirName] of [
    ['commands', commandsDirExists, 'commands', 'commands'],
    ['agents', agentsDirExists, 'agents', 'agents'],
    ['outputStyles', outputStylesDirExists, 'output-styles', 'output-styles'],
    ['themes', themesDirExists, 'themes', 'themes'],
  ] as const) {
    let declared: unknown
    let manifestFields: string[] = [key]
    if (key === 'themes') {
      declared = manifest.experimental?.themes ?? manifest.themes
      manifestFields = []
      if (manifest.experimental?.themes) {
        manifestFields.push('experimental.themes')
      }
      if (manifest.themes) manifestFields.push('themes')
    } else if (key === 'outputStyles') {
      declared = manifest.outputStyles
      manifestFields = []
      if (manifest.outputStyles) manifestFields.push('outputStyles')
    } else {
      declared = manifest[key]
    }
    if (!declared || !dirExists) continue
    logPluginFolderShadowed(manifest.name, marketplace, component)
    const defaultDir = join(pluginPath, dirName)
    if (declaresPathInDirectory(declared, pluginPath, defaultDir)) continue
    logForDebugging(
      `Plugin ${manifest.name}: ${dirName}/ folder exists but is not auto-loaded because the manifest sets ${manifestFields.map(field => `"${field}"`).join(' and ')}`,
    )
    warnings.push({
      type: 'folder-shadowed-by-manifest',
      source,
      plugin: manifest.name,
      component,
      folderPath: defaultDir,
      manifestFields,
    })
  }
  if (
    (manifest.experimental?.monitors ?? manifest.monitors) !== undefined &&
    (await pathExists(join(pluginPath, 'monitors', 'monitors.json')))
  ) {
    logPluginFolderShadowed(manifest.name, marketplace, 'monitors')
  }

  // A default directory is loaded only when the manifest does not declare the
  // field; skills/ is loaded even when the manifest declares other skill paths
  const loadCommandsDir = !manifest.commands && commandsDirExists
  const loadAgentsDir = !manifest.agents && agentsDirExists
  const loadSkillsDir = skillsDirExists
  const manifestOutputStyles = manifest.outputStyles
  const loadOutputStylesDir = !manifestOutputStyles && outputStylesDirExists
  const loadThemesDir =
    !(manifest.experimental?.themes ?? manifest.themes) && themesDirExists
  const loadUnusedDir = false

  const commandsPath = join(pluginPath, 'commands')
  if (loadCommandsDir) {
    plugin.commandsPath = commandsPath
  }

  // Step 3a: Process additional command paths from manifest
  if (manifest.commands) {
    // Check if it's an object mapping (record of command name → metadata)
    const firstValue = Object.values(manifest.commands)[0]
    if (
      typeof manifest.commands === 'object' &&
      !Array.isArray(manifest.commands) &&
      firstValue &&
      typeof firstValue === 'object' &&
      ('source' in firstValue || 'content' in firstValue)
    ) {
      // Object mapping format: { "about": { "source": "./README.md", ... } }
      const commandsMetadata: Record<string, CommandMetadata> = {}
      const validPaths: string[] = []

      // Parallelize pathExists checks; process results in order to keep
      // error/log ordering deterministic.
      const entries = Object.entries(manifest.commands)
      const checks = await Promise.all(
        entries.map(async ([commandName, metadata]) => {
          if (!metadata || typeof metadata !== 'object') {
            return { commandName, metadata, kind: 'skip' as const }
          }
          if (metadata.source) {
            const fullPath = resolveContainedPluginPath(
              pluginPath,
              metadata.source,
            )
            return {
              commandName,
              metadata,
              kind: 'source' as const,
              fullPath,
              exists: fullPath !== null && (await pathExists(fullPath)),
            }
          }
          if (metadata.content) {
            return { commandName, metadata, kind: 'content' as const }
          }
          return { commandName, metadata, kind: 'skip' as const }
        }),
      )
      for (const check of checks) {
        if (check.kind === 'skip') continue
        if (check.kind === 'content') {
          // For inline content commands, add metadata without path
          commandsMetadata[check.commandName] = check.metadata
          continue
        }
        // kind === 'source'
        if (check.fullPath === null) {
          logForDebugging(
            `Command ${check.commandName} source ${check.metadata.source} specified in manifest but escapes plugin directory for ${manifest.name}`,
            { level: 'error' },
          )
          errors.push({
            type: 'path-traversal',
            source,
            plugin: manifest.name,
            path: check.metadata.source ?? '',
            component: 'commands',
          })
        } else if (check.exists) {
          validPaths.push(check.fullPath)
          commandsMetadata[check.commandName] = check.metadata
        } else {
          logForDebugging(
            `Command ${check.commandName} path ${check.metadata.source} specified in manifest but not found at ${check.fullPath} for ${manifest.name}`,
            { level: 'error' },
          )
          errors.push({
            type: 'path-not-found',
            source,
            plugin: manifest.name,
            path: check.fullPath,
            component: 'commands',
          })
        }
      }

      // Set commandsPaths if there are file-based commands
      if (validPaths.length > 0) {
        plugin.commandsPaths = validPaths
      }
      // Set commandsMetadata if there are any commands (file-based or inline)
      if (Object.keys(commandsMetadata).length > 0) {
        plugin.commandsMetadata = commandsMetadata
      }
    } else {
      // Path or array of paths format
      const commandPaths = Array.isArray(manifest.commands)
        ? manifest.commands
        : [manifest.commands]

      // Parallelize pathExists checks; process results in order.
      const checks = await Promise.all(
        commandPaths.map(async cmdPath => {
          if (typeof cmdPath !== 'string') {
            return { cmdPath, kind: 'invalid' as const }
          }
          const fullPath = resolveContainedPluginPath(pluginPath, cmdPath)
          return {
            cmdPath,
            kind: 'path' as const,
            fullPath,
            exists: fullPath !== null && (await pathExists(fullPath)),
          }
        }),
      )
      const validPaths: string[] = []
      for (const check of checks) {
        if (check.kind === 'invalid') {
          logForDebugging(
            `Unexpected command format in manifest for ${manifest.name}`,
            { level: 'error' },
          )
          continue
        }
        if (check.fullPath === null) {
          logForDebugging(
            `Command path ${check.cmdPath} specified in manifest but escapes plugin directory for ${manifest.name}`,
            { level: 'error' },
          )
          errors.push({
            type: 'path-traversal',
            source,
            plugin: manifest.name,
            path: check.cmdPath,
            component: 'commands',
          })
          continue
        }
        if (check.exists) {
          validPaths.push(check.fullPath)
        } else {
          logForDebugging(
            `Command path ${check.cmdPath} specified in manifest but not found at ${check.fullPath} for ${manifest.name}`,
            { level: 'error' },
          )
          errors.push({
            type: 'path-not-found',
            source,
            plugin: manifest.name,
            path: check.fullPath,
            component: 'commands',
          })
        }
      }

      if (validPaths.length > 0) {
        plugin.commandsPaths = validPaths
      }
    }
  }

  // Step 4: Register agents directory if detected
  const agentsPath = join(pluginPath, 'agents')
  if (loadAgentsDir) {
    plugin.agentsPath = agentsPath
  }

  // Step 4a: Process additional agent paths from manifest
  if (manifest.agents) {
    const agentPaths = Array.isArray(manifest.agents)
      ? manifest.agents
      : [manifest.agents]

    const validPaths = await validatePluginPaths(
      agentPaths,
      pluginPath,
      manifest.name,
      source,
      'agents',
      'Agent',
      'specified in manifest but',
      errors,
    )

    if (validPaths.length > 0) {
      plugin.agentsPaths = validPaths
    }
  }

  // Step 4b: Register skills directory if detected
  const skillsPath = join(pluginPath, 'skills')
  if (loadSkillsDir) {
    plugin.skillsPath = skillsPath
  }

  // Step 4c: Process additional skill paths from manifest
  if (manifest.skills) {
    const skillPaths = Array.isArray(manifest.skills)
      ? manifest.skills
      : [manifest.skills]

    // Declared paths that are the default skills/ directory are not listed
    // again; a skills-dir plugin also does not list its own root
    const defaultSkillsPath = resolve(skillsPath)
    const rootPath = resolve(pluginPath)
    const validPaths = (
      await validatePluginPaths(
        skillPaths,
        pluginPath,
        manifest.name,
        source,
        'skills',
        'Skill',
        'specified in manifest but',
        errors,
        true,
      )
    ).filter(path => {
      const resolvedPath = resolve(path)
      if (resolvedPath === defaultSkillsPath) return false
      if (
        marketplace === SKILLS_DIR_MARKETPLACE_NAME &&
        resolvedPath === rootPath
      ) {
        return false
      }
      return true
    })

    if (validPaths.length > 0) {
      plugin.skillsPaths = validPaths
    }
  } else if (!loadSkillsDir && marketplace !== SKILLS_DIR_MARKETPLACE_NAME) {
    // A plugin without skills/ can be a single skill: SKILL.md at its root
    if (await pathExists(join(pluginPath, 'SKILL.md'))) {
      plugin.skillsPaths = [pluginPath]
    }
  }

  // Step 4d: Register output-styles directory if detected
  const outputStylesPath = join(pluginPath, 'output-styles')
  if (loadOutputStylesDir) {
    plugin.outputStylesPath = outputStylesPath
  }

  // Step 4e: Process additional output style paths from manifest
  if (manifestOutputStyles) {
    const outputStylePaths = Array.isArray(manifestOutputStyles)
      ? manifestOutputStyles
      : [manifestOutputStyles]

    const validPaths = await validatePluginPaths(
      outputStylePaths,
      pluginPath,
      manifest.name,
      source,
      'output-styles',
      'Output style',
      'specified in manifest but',
      errors,
    )

    if (validPaths.length > 0) {
      plugin.outputStylesPaths = validPaths
    }
  }

  // Step 4f: Register themes directory if detected
  const themesPath = join(pluginPath, 'themes')
  if (loadThemesDir) {
    plugin.themesPath = themesPath
  }

  // Step 4g: Process additional theme paths from manifest
  const manifestThemes = manifest.experimental?.themes ?? manifest.themes
  if (manifestThemes) {
    const themePaths = Array.isArray(manifestThemes)
      ? manifestThemes
      : [manifestThemes]

    const validPaths = await validatePluginPaths(
      themePaths,
      pluginPath,
      manifest.name,
      source,
      'themes',
      'Theme',
      'specified in manifest but',
      errors,
    )

    if (validPaths.length > 0) {
      plugin.themesPaths = validPaths
    }
  }

  // Step 5: Load hooks configuration
  let mergedHooks: HooksSettings | undefined
  const loadedHookPaths = new Set<string>() // Track loaded hook files

  // Load from standard hooks/hooks.json if it exists
  const standardHooksPath = join(pluginPath, 'hooks', 'hooks.json')
  if (await pathExists(standardHooksPath)) {
    try {
      mergedHooks = await loadPluginHooks(standardHooksPath, manifest.name)
      // Track the normalized path to prevent duplicate loading
      try {
        loadedHookPaths.add(await realpath(standardHooksPath))
      } catch {
        // If realpathSync fails, use original path
        loadedHookPaths.add(standardHooksPath)
      }
      logForDebugging(
        `Read hooks.json for plugin ${manifest.name} (enabled=${enabled}${enabled ? '' : '; will NOT register, plugin is disabled'}): ${standardHooksPath}`,
      )
    } catch (error) {
      const errorMsg = errorMessage(error)
      logForDebugging(
        `Failed to load hooks for ${manifest.name}: ${errorMsg}`,
        {
          level: 'error',
        },
      )
      errors.push({
        type: 'hook-load-failed',
        source,
        plugin: manifest.name,
        hookPath: standardHooksPath,
        reason: errorMsg,
      })
    }
  }

  // Load and merge hooks from manifest.hooks if specified
  if (manifest.hooks) {
    const manifestHooksArray = Array.isArray(manifest.hooks)
      ? manifest.hooks
      : [manifest.hooks]

    for (const hookSpec of manifestHooksArray) {
      if (typeof hookSpec === 'string') {
        // Path to additional hooks file
        const hookFilePath = resolveContainedPluginPath(pluginPath, hookSpec)
        if (hookFilePath === null) {
          logForDebugging(
            `Hooks file ${hookSpec} specified in manifest but escapes plugin directory for ${manifest.name}`,
            { level: 'error' },
          )
          errors.push({
            type: 'path-traversal',
            source,
            plugin: manifest.name,
            path: hookSpec,
            component: 'hooks',
          })
          continue
        }
        if (!(await pathExists(hookFilePath))) {
          logForDebugging(
            `Hooks file ${hookSpec} specified in manifest but not found at ${hookFilePath} for ${manifest.name}`,
            { level: 'error' },
          )
          errors.push({
            type: 'path-not-found',
            source,
            plugin: manifest.name,
            path: hookFilePath,
            component: 'hooks',
          })
          continue
        }

        // Check if this path resolves to an already-loaded hooks file
        let normalizedPath: string
        try {
          normalizedPath = await realpath(hookFilePath)
        } catch {
          // If realpathSync fails, use original path
          normalizedPath = hookFilePath
        }

        if (loadedHookPaths.has(normalizedPath)) {
          logForDebugging(
            `Skipping duplicate hooks file for plugin ${manifest.name}: ${hookSpec} ` +
              `(resolves to already-loaded file: ${normalizedPath})`,
          )
          if (strict) {
            const errorMsg = `Duplicate hooks file detected: ${hookSpec} resolves to already-loaded file ${normalizedPath}. The standard hooks/hooks.json is loaded automatically, so manifest.hooks should only reference additional hook files.`
            logForDebugging(errorMsg, { level: 'error' })
            errors.push({
              type: 'hook-load-failed',
              source,
              plugin: manifest.name,
              hookPath: hookFilePath,
              reason: errorMsg,
            })
          }
          continue
        }

        try {
          const additionalHooks = await loadPluginHooks(
            hookFilePath,
            manifest.name,
          )
          try {
            mergedHooks = mergeHooksSettings(mergedHooks, additionalHooks)
            loadedHookPaths.add(normalizedPath)
            logForDebugging(
              `Read manifest hooks for plugin ${manifest.name} (enabled=${enabled}${enabled ? '' : '; will NOT register, plugin is disabled'}): ${hookSpec}`,
            )
          } catch (mergeError) {
            const mergeErrorMsg = errorMessage(mergeError)
            logForDebugging(
              `Failed to merge hooks from ${hookSpec} for ${manifest.name}: ${mergeErrorMsg}`,
              { level: 'error' },
            )
            logError(toError(mergeError))
            errors.push({
              type: 'hook-load-failed',
              source,
              plugin: manifest.name,
              hookPath: hookFilePath,
              reason: `Failed to merge: ${mergeErrorMsg}`,
            })
          }
        } catch (error) {
          const errorMsg = errorMessage(error)
          logForDebugging(
            `Failed to load hooks from ${hookSpec} for ${manifest.name}: ${errorMsg}`,
            { level: 'error' },
          )
          errors.push({
            type: 'hook-load-failed',
            source,
            plugin: manifest.name,
            hookPath: hookFilePath,
            reason: errorMsg,
          })
        }
      } else if (typeof hookSpec === 'object') {
        // Inline hooks
        mergedHooks = mergeHooksSettings(mergedHooks, hookSpec as HooksSettings)
      }
    }
  }

  if (mergedHooks) {
    plugin.hooksConfig = mergedHooks
  }

  // Step 6: Load monitors (manifest.monitors or monitors/monitors.json)
  const monitors = await loadPluginMonitors(
    pluginPath,
    manifest,
    source,
    errors,
  )
  if (monitors) {
    plugin.monitors = monitors
  }

  // Step 7: Load plugin settings
  // Settings can come from settings.json in the plugin directory or from manifest.settings
  // Only keys in PLUGIN_SETTINGS_KEYS are kept
  const pluginSettings = await loadPluginSettings(pluginPath, manifest)
  if (pluginSettings) {
    plugin.settings = pluginSettings
  }

  return { plugin, errors, warnings, hasManifest: manifestPath !== null }
}

/**
 * Schema derived from SettingsSchema that only keeps keys plugins are allowed to set.
 * Uses .strip() so unknown keys are silently removed during parsing.
 */
const PluginSettingsSchema = lazySchema(() =>
  SettingsSchema()
    .pick(
      Object.fromEntries(PLUGIN_SETTINGS_KEYS.map(k => [k, true])) as {
        [K in (typeof PLUGIN_SETTINGS_KEYS)[number]]: true
      },
    )
    .strip(),
)

/**
 * Parse raw settings through PluginSettingsSchema, returning only allowlisted keys.
 * Returns undefined if parsing fails or all keys are filtered out.
 */
function parsePluginSettings(
  raw: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const result = PluginSettingsSchema().safeParse(raw)
  if (!result.success) {
    return undefined
  }
  const data = result.data
  if (Object.keys(data).length === 0) {
    return undefined
  }
  return data
}

/**
 * Load plugin settings from settings.json file or manifest.settings.
 * settings.json takes priority over manifest.settings when both exist.
 * Only allowlisted keys are included in the result.
 */
async function loadPluginSettings(
  pluginPath: string,
  manifest: PluginManifest,
): Promise<Record<string, unknown> | undefined> {
  // Try loading settings.json from the plugin directory
  const settingsJsonPath = join(pluginPath, 'settings.json')
  // Set when settings.json is there but can't be read or parsed
  let parseFailed = false
  try {
    const content = await readFile(settingsJsonPath, { encoding: 'utf-8' })
    const parsed = jsonParse(content)
    if (isRecord(parsed)) {
      const filtered = parsePluginSettings(parsed)
      if (filtered) {
        logForDebugging(
          `Loaded settings from settings.json for plugin ${manifest.name}`,
        )
        logFeatureOk('plugin_load_settings')
        return filtered
      }
    }
  } catch (e: unknown) {
    // Missing/inaccessible is expected - settings.json is optional
    if (!isFsInaccessible(e)) {
      parseFailed = true
      logForDebugging(
        `Failed to parse settings.json for plugin ${manifest.name}: ${e}`,
        { level: 'warn' },
      )
    }
  }

  // Fall back to manifest.settings
  if (manifest.settings) {
    const filtered = parsePluginSettings(
      manifest.settings as Record<string, unknown>,
    )
    if (filtered) {
      logForDebugging(
        `Loaded settings from manifest for plugin ${manifest.name}`,
      )
      if (parseFailed) {
        logFeatureSad(
          'plugin_load_settings',
          'plugin_load_settings_parse_failed',
        )
      } else {
        logFeatureOk('plugin_load_settings')
      }
      return filtered
    }
  }

  if (parseFailed) {
    logFeatureSad('plugin_load_settings', 'plugin_load_settings_parse_failed')
  } else {
    logFeatureOk('plugin_load_settings')
  }
  return undefined
}

/**
 * Merge two HooksSettings objects
 */
function mergeHooksSettings(
  base: HooksSettings | undefined,
  additional: HooksSettings,
): HooksSettings {
  if (!base) {
    return additional
  }

  const merged = { ...base }

  for (const [event, matchers] of Object.entries(additional)) {
    if (!merged[event as keyof HooksSettings]) {
      merged[event as keyof HooksSettings] = matchers
    } else {
      // Merge matchers for this event
      merged[event as keyof HooksSettings] = [
        ...(merged[event as keyof HooksSettings] || []),
        ...matchers,
      ]
    }
  }

  return merged
}

/**
 * Shared discovery/policy/merge pipeline for both load modes.
 *
 * Resolves enabledPlugins → marketplace entries, runs enterprise policy
 * checks, pre-loads catalogs, then dispatches each entry to the full or
 * cache-only per-entry loader. The ONLY difference between loadAllPlugins
 * and loadAllPluginsCacheOnly is which loader runs — discovery and policy
 * are identical.
 */
async function loadPluginsFromMarketplaces({
  cacheOnly,
}: {
  cacheOnly: boolean
}): Promise<{
  plugins: LoadedPlugin[]
  errors: PluginError[]
  warnings: PluginWarning[]
}> {
  const settings = getSettings_DEPRECATED()
  // Merge --add-dir plugins at lowest priority; standard settings win on conflict
  const enabledPlugins = {
    ...getAddDirEnabledPlugins(),
    ...(settings.enabledPlugins || {}),
  }
  const plugins: LoadedPlugin[] = []
  const errors: PluginError[] = []
  const warnings: PluginWarning[] = []

  // Filter to plugin@marketplace format and validate
  const marketplacePluginEntries = Object.entries(enabledPlugins).filter(
    ([key, value]) => {
      // Check if it's in plugin@marketplace format (includes both enabled and disabled)
      const isValidFormat = PluginIdSchema().safeParse(key).success
      if (!isValidFormat || value === undefined) return false
      // Skip built-in plugins — handled separately by getBuiltinPlugins() —
      // and plugins loaded straight from a directory
      const { marketplace } = parsePluginIdentifier(key)
      return (
        marketplace !== BUILTIN_MARKETPLACE_NAME &&
        !isDirectoryMarketplaceName(marketplace)
      )
    },
  )

  // Load known marketplaces config to look up sources for policy checking.
  // Use the Safe variant so a corrupted config file doesn't crash all plugin
  // loading — this is a read-only path, so returning {} degrades gracefully.
  const knownMarketplaces = await loadKnownMarketplacesConfigSafe()

  // Fail-closed guard for enterprise policy: if a policy IS configured and we
  // cannot resolve a marketplace's source (config returned {} due to corruption,
  // or entry missing), we must NOT silently skip the policy check and load the
  // plugin anyway. Before Safe, a corrupted config crashed everything (loud,
  // fail-closed). With Safe + no guard, the policy check short-circuits on
  // undefined marketplaceConfig and the fallback path (getPluginByIdCacheOnly)
  // loads the plugin unchecked — a silent fail-open. This guard restores
  // fail-closed: unknown source + active policy → block.
  //
  // Allowlist: any value (including []) is active — empty allowlist = deny all.
  // Blocklist: only entries that name a marketplace source count — an empty []
  // or one holding just the skills-dir sentinel is a no-op.
  const strictAllowlist = getStrictKnownMarketplaces()
  const blocklist = getBlockedMarketplaces()
  const hasEnterprisePolicy =
    strictAllowlist !== null ||
    (blocklist !== null &&
      blocklist.some(entry => entry.source !== 'skills-dir'))

  // Pre-load marketplace catalogs once per marketplace rather than re-reading
  // known_marketplaces.json + marketplace.json for every plugin. This is the
  // hot path — with N plugins across M marketplaces, the old per-plugin
  // getPluginByIdCacheOnly() did 2N config reads + N catalog reads; this does M.
  const uniqueMarketplaces = new Set(
    marketplacePluginEntries
      .map(([pluginId]) => parsePluginIdentifier(pluginId).marketplace)
      .filter((m): m is string => !!m),
  )
  const marketplaceCatalogs = new Map<
    string,
    Awaited<ReturnType<typeof getMarketplaceCacheOnly>>
  >()
  await Promise.all(
    [...uniqueMarketplaces].map(async name => {
      marketplaceCatalogs.set(name, await getMarketplaceCacheOnly(name))
    }),
  )

  // Look up installed versions once so the first-pass ZIP cache check
  // can hit even when the marketplace entry omits `version`.
  const installedPluginsData = getInMemoryInstalledPlugins()

  // Load all marketplace plugins in parallel for faster startup
  const results = await Promise.allSettled(
    marketplacePluginEntries.map(async ([pluginId, enabledValue]) => {
      const { name: pluginName, marketplace: marketplaceName } =
        parsePluginIdentifier(pluginId)

      // Check if marketplace source is allowed by enterprise policy
      const marketplaceConfig = knownMarketplaces[marketplaceName!]

      // Fail-closed: if enterprise policy is active and we can't look up the
      // marketplace source (config corrupted/empty, or entry missing), block
      // rather than silently skip the policy check. See hasEnterprisePolicy
      // comment above for the fail-open hazard this guards against.
      //
      // This also fires for the "stale enabledPlugins entry with no registered
      // marketplace" case, which is a UX trade-off: the user gets a policy
      // error instead of plugin-not-found. Accepted because the fallback path
      // (getPluginByIdCacheOnly) does a raw cast of known_marketplaces.json
      // with NO schema validation — if one entry is malformed enough to fail
      // our validation but readable enough for the raw cast, it would load
      // unchecked. Unverifiable source + active policy → block, always.
      if (!marketplaceConfig && hasEnterprisePolicy) {
        // We can't know whether the unverifiable source would actually be in
        // the blocklist or not in the allowlist — so pick the error variant
        // that matches whichever policy IS configured. If an allowlist exists,
        // "not in allowed list" is the right framing; if only a blocklist
        // exists, "blocked by blocklist" is less misleading than showing an
        // empty allowed-sources list.
        errors.push({
          type: 'marketplace-blocked-by-policy',
          source: pluginId,
          plugin: pluginName,
          marketplace: marketplaceName!,
          blockedByBlocklist: strictAllowlist === null,
          allowedSources: (strictAllowlist ?? []).map(s =>
            formatSourceForDisplay(s),
          ),
        })
        return null
      }

      if (
        marketplaceConfig &&
        !isSourceAllowedByPolicy(marketplaceConfig.source)
      ) {
        // Check if explicitly blocked vs not in allowlist for better error context
        const isBlocked = isSourceInBlocklist(marketplaceConfig.source)
        const allowlist = getStrictKnownMarketplaces() || []
        errors.push({
          type: 'marketplace-blocked-by-policy',
          source: pluginId,
          plugin: pluginName,
          marketplace: marketplaceName!,
          blockedByBlocklist: isBlocked,
          allowedSources: isBlocked
            ? []
            : allowlist.map(s => formatSourceForDisplay(s)),
        })
        return null
      }

      // Look up plugin entry from pre-loaded marketplace catalog (no per-plugin I/O).
      // Fall back to getPluginByIdCacheOnly if the catalog couldn't be pre-loaded.
      let result: Awaited<ReturnType<typeof getPluginByIdCacheOnly>> = null
      const marketplace = marketplaceCatalogs.get(marketplaceName!)
      if (marketplace && marketplaceConfig) {
        const entry = marketplace.plugins.find(p => p.name === pluginName)
        if (entry) {
          result = {
            entry,
            marketplaceInstallLocation: marketplaceConfig.installLocation,
          }
        }
      } else {
        result = await getPluginByIdCacheOnly(pluginId)
      }

      if (!result) {
        errors.push({
          type: 'plugin-not-found',
          source: pluginId,
          pluginId: pluginName!,
          marketplace: marketplaceName!,
        })
        return null
      }

      // installed_plugins.json records what's actually cached on disk
      // (version for the full loader's first-pass probe, installPath for
      // the cache-only loader's direct read).
      const installEntry = await pickUsableInstallation(
        installedPluginsData.plugins[pluginId],
      )
      const loaded = await (cacheOnly
        ? loadPluginFromMarketplaceEntryCacheOnly(
            result.entry,
            result.marketplaceInstallLocation,
            marketplaceConfig?.source,
            pluginId,
            enabledValue === true,
            errors,
            warnings,
            installEntry?.installPath,
          )
        : loadPluginFromMarketplaceEntry(
            result.entry,
            result.marketplaceInstallLocation,
            marketplaceConfig?.source,
            pluginId,
            enabledValue === true,
            errors,
            warnings,
            installEntry?.version,
          ))
      if (loaded && installEntry?.resolvedVersion !== undefined) {
        loaded.resolvedVersion = installEntry.resolvedVersion
      }
      return loaded
    }),
  )

  for (const [i, result] of results.entries()) {
    if (result.status === 'fulfilled' && result.value) {
      plugins.push(result.value)
    } else if (result.status === 'rejected') {
      const err = toError(result.reason)
      const pluginId = marketplacePluginEntries[i]![0]
      logForDebugging(`Failed to load plugin ${pluginId}: ${err.message}`, {
        level: 'error',
      })
      errors.push({
        type: 'generic-error',
        source: pluginId,
        plugin: textBefore(pluginId, '@'),
        error: err.message,
      })
    }
  }

  return { plugins, errors, warnings }
}

/**
 * Cache-only variant of loadPluginFromMarketplaceEntry.
 *
 * Skips network (cachePlugin) and disk-copy (copyPluginToVersionedCache).
 * Reads directly from the recorded installPath; if the recorded content is
 * missing, emits 'plugin-cache-miss'. An external plugin with no recorded
 * installPath is looked up in the versioned and seed caches, and failing that
 * reported as 'plugin-cache-miss' or 'plugin-not-installed' depending on where
 * it is enabled. Still extracts ZIP-cached plugins (local, fast).
 * Relative-path plugins of other marketplaces are read from the marketplace
 * directory when installPath has no usable cache: none recorded, no content,
 * or (for a directory) a component path the entry declares is missing.
 * Relative-path plugins of local (file / directory) marketplaces ignore
 * installPath and resolve against the marketplace directory; missing
 * directories there are reported as 'generic-error', as is a relative path
 * that another marketplace no longer has.
 */
async function loadPluginFromMarketplaceEntryCacheOnly(
  entry: PluginMarketplaceEntry,
  marketplaceInstallLocation: string,
  marketplaceSource: MarketplaceSource | undefined,
  pluginId: string,
  enabled: boolean,
  errorsOut: PluginError[],
  warningsOut: PluginWarning[],
  installPath: string | undefined,
): Promise<LoadedPlugin | null> {
  let pluginPath: string

  if (typeof entry.source === 'string') {
    // Local-directory marketplaces are loaded from the marketplace dir, not
    // from the versioned cache.
    const isLocalMarketplace =
      marketplaceSource && isLocalMarketplaceSource(marketplaceSource)
    // Prefer the installed cache copy so ${CLAUDE_PLUGIN_ROOT} points at it,
    // not at the marketplace source dir.
    if (
      !isLocalMarketplace &&
      installPath &&
      (installPath.endsWith('.zip')
        ? await pathExists(installPath)
        : (await cacheDirHasPluginContent(installPath)) &&
          (await cacheMatchesDeclaredPaths(installPath, entry, pluginId)))
    ) {
      pluginPath = installPath
    } else {
      // Local relative path — read from the marketplace source dir directly.
      // Skip copyPluginToVersionedCache; startup doesn't need a fresh copy.
      let marketplaceDir: string
      try {
        marketplaceDir = (await stat(marketplaceInstallLocation)).isDirectory()
          ? marketplaceInstallLocation
          : join(marketplaceInstallLocation, '..')
      } catch {
        errorsOut.push(
          isLocalMarketplace
            ? {
                type: 'generic-error',
                source: pluginId,
                error: `Marketplace directory not found at path: ${marketplaceInstallLocation}`,
              }
            : {
                type: 'plugin-cache-miss',
                source: pluginId,
                plugin: entry.name,
                installPath: marketplaceInstallLocation,
              },
        )
        return null
      }
      pluginPath = join(marketplaceDir, entry.source)
      if (!(await pathExists(pluginPath))) {
        errorsOut.push(
          isLocalMarketplace
            ? {
                type: 'generic-error',
                source: pluginId,
                error: `Plugin directory not found at path: ${pluginPath}. Check that the marketplace entry has the correct path.`,
              }
            : {
                type: 'generic-error',
                source: pluginId,
                plugin: entry.name,
                error: `Plugin source "${entry.source}" not found in the ${parsePluginIdentifier(pluginId).marketplace} marketplace — the plugin may have been removed. Disable it via /plugin to clear this warning.`,
              },
        )
        return null
      }
    }
  } else if (
    installPath &&
    (installPath.endsWith('.zip')
      ? await pathExists(installPath)
      : await cacheDirHasPluginContent(installPath))
  ) {
    // External source (npm/github/url/git-subdir) — use recorded installPath.
    pluginPath = installPath
  } else if (!installPath) {
    // No recorded install: a plugin that user, local, flag or policy settings
    // enable is looked up in the versioned cache; the seed caches are probed
    // either way.
    const enabledOutsideProject = (
      [
        'userSettings',
        'localSettings',
        'flagSettings',
        'policySettings',
      ] as const
    ).some(
      source => getSettingsForSource(source)?.enabledPlugins?.[pluginId] === true,
    )
    const version = await calculatePluginVersion(
      pluginId,
      entry.source,
      undefined,
      undefined,
      entry.version,
      'sha' in entry.source ? entry.source.sha : undefined,
    )
    let cachedPath: string | undefined
    if (enabledOutsideProject) {
      const zipPath = getVersionedZipCachePath(pluginId, version)
      const versionedPath = getVersionedCachePath(pluginId, version)
      if (isPluginZipCacheEnabled() && (await pathExists(zipPath))) {
        cachedPath = zipPath
      } else if (await cacheDirHasPluginContent(versionedPath)) {
        await removeOrphanedMarker(versionedPath)
        cachedPath = versionedPath
      }
    }
    if (!cachedPath) {
      cachedPath =
        (await probeSeedCache(pluginId, version)) ??
        (version === 'unknown'
          ? await probeSeedCacheAnyVersion(pluginId)
          : null) ??
        undefined
    }
    if (cachedPath) {
      pluginPath = cachedPath
    } else if (enabledOutsideProject) {
      errorsOut.push({
        type: 'plugin-cache-miss',
        source: pluginId,
        plugin: entry.name,
        installPath: '(not recorded)',
      })
      return null
    } else {
      errorsOut.push({
        type: 'plugin-not-installed',
        source: pluginId,
        plugin: entry.name,
      })
      return null
    }
  } else {
    errorsOut.push({
      type: 'plugin-cache-miss',
      source: pluginId,
      plugin: entry.name,
      installPath,
    })
    return null
  }

  // Zip cache extraction — must still happen in cacheOnly mode (invariant 4)
  if (isPluginZipCacheEnabled() && pluginPath.endsWith('.zip')) {
    const sessionDir = await getSessionPluginCachePath()
    const extractDir = join(
      sessionDir,
      pluginId.replace(/[^a-zA-Z0-9@\-_]/g, '-'),
    )
    try {
      await extractZipToDirectory(pluginPath, extractDir)
      pluginPath = extractDir
    } catch (error) {
      logForDebugging(`Failed to extract plugin ZIP ${pluginPath}: ${error}`, {
        level: 'error',
      })
      errorsOut.push({
        type: 'plugin-cache-miss',
        source: pluginId,
        plugin: entry.name,
        installPath: pluginPath,
      })
      return null
    }
  }

  // Delegate to the shared tail — identical to the full loader from here
  return finishLoadingPluginFromPath(
    entry,
    pluginId,
    enabled,
    errorsOut,
    warningsOut,
    pluginPath,
  )
}

/**
 * Load a plugin from a marketplace entry based on its source configuration.
 *
 * Handles different source types:
 * - Relative path: Loads from marketplace repo directory
 * - npm/github/url: Caches then loads from cache
 *
 * @param marketplaceSource - Source of the plugin's marketplace. Relative-path
 *   plugins of local (file / directory) marketplaces load straight from the
 *   marketplace directory; other relative-path plugins are copied to the
 *   versioned cache.
 *
 * @param installedVersion - Version from installed_plugins.json, used as a
 *   first-pass hint for the versioned cache lookup when the marketplace entry
 *   omits `version`. Avoids re-cloning external plugins just to discover the
 *   version we already recorded at install time.
 *
 * Returns both the loaded plugin and any errors encountered during loading.
 * Errors include missing component files and hook load failures.
 */
async function loadPluginFromMarketplaceEntry(
  entry: PluginMarketplaceEntry,
  marketplaceInstallLocation: string,
  marketplaceSource: MarketplaceSource | undefined,
  pluginId: string,
  enabled: boolean,
  errorsOut: PluginError[],
  warningsOut: PluginWarning[],
  installedVersion?: string,
): Promise<LoadedPlugin | null> {
  logForDebugging(
    `Loading plugin ${entry.name} from source: ${jsonStringify(entry.source)}`,
  )
  let pluginPath: string

  if (typeof entry.source === 'string') {
    // Relative path - resolve relative to marketplace install location
    const marketplaceDir = (
      await stat(marketplaceInstallLocation)
    ).isDirectory()
      ? marketplaceInstallLocation
      : join(marketplaceInstallLocation, '..')
    const sourcePluginPath = join(marketplaceDir, entry.source)

    if (!(await pathExists(sourcePluginPath))) {
      logForDebugging(`Plugin path not found: ${sourcePluginPath}`, {
        level: 'error',
      })
      errorsOut.push({
        type: 'generic-error',
        source: pluginId,
        error: `Plugin directory not found at path: ${sourcePluginPath}. Check that the marketplace entry has the correct path.`,
      })
      return null
    }

    if (marketplaceSource && isLocalMarketplaceSource(marketplaceSource)) {
      // Local-directory marketplace: load straight from the marketplace dir
      pluginPath = sourcePluginPath
    } else {
      // Copy other local plugins to versioned cache
      try {
        // Try to load manifest from plugin directory to check for version field first
        let pluginManifest: PluginManifest | undefined
        try {
          pluginManifest = (
            await loadPluginManifest(sourcePluginPath, entry.name, entry.source)
          ).manifest
        } catch {
          // Manifest loading failed - will fall back to provided version or git SHA
        }

        // Calculate version with fallback order:
        // 1. Plugin manifest version, 2. Marketplace entry version, 3. Git SHA, 4. 'unknown'
        const version = await calculatePluginVersion(
          pluginId,
          entry.source,
          pluginManifest,
          marketplaceDir,
          entry.version, // Marketplace entry version as fallback
        )

        // Copy to versioned cache
        pluginPath = await copyPluginToVersionedCache(
          sourcePluginPath,
          pluginId,
          version,
          entry,
          marketplaceDir,
        )

        logForDebugging(
          `Copied plugin ${entry.name} to versioned cache: ${pluginPath}`,
        )
      } catch (error) {
        // If copy fails, fall back to loading from marketplace directly
        const errorMsg = errorMessage(error)
        logForDebugging(
          `Failed to copy plugin ${entry.name} to versioned cache: ${errorMsg}. Using marketplace path.`,
          { level: 'warn' },
        )
        pluginPath = sourcePluginPath
      }
    }
  } else {
    // External source (npm, github, url, pip) - always use versioned cache
    try {
      // Calculate version with fallback order:
      // 1. No manifest yet, 2. installed_plugins.json version,
      //    3. Marketplace entry version, 4. source.sha (pinned commits — the
      //    exact value the post-clone call at cached.gitCommitSha would see),
      //    5. 'unknown' → ref-tracked, falls through to clone by design.
      const version = await calculatePluginVersion(
        pluginId,
        entry.source,
        undefined,
        undefined,
        installedVersion ?? entry.version,
        'sha' in entry.source ? entry.source.sha : undefined,
      )

      const versionedPath = getVersionedCachePath(pluginId, version)

      // Check for cached version — ZIP file (zip cache mode) or directory
      const zipPath = getVersionedZipCachePath(pluginId, version)
      if (isPluginZipCacheEnabled() && (await pathExists(zipPath))) {
        logForDebugging(
          `Using versioned cached plugin ZIP ${entry.name} from ${zipPath}`,
        )
        pluginPath = zipPath
      } else if (await cacheDirHasPluginContent(versionedPath)) {
        await removeOrphanedMarker(versionedPath)
        logForDebugging(
          `Using versioned cached plugin ${entry.name} from ${versionedPath}`,
        )
        pluginPath = versionedPath
      } else {
        // Seed cache probe (CCR pre-baked images, read-only). Seed content is
        // frozen at image build time — no freshness concern, 'whatever's there'
        // is what the image builder put there. Primary cache is NOT probed
        // here; ref-tracked sources fall through to clone (the re-clone IS
        // the freshness mechanism). If the clone fails, the plugin is simply
        // disabled for this session — errorsOut.push below surfaces it.
        const seedPath =
          (await probeSeedCache(pluginId, version)) ??
          (version === 'unknown'
            ? await probeSeedCacheAnyVersion(pluginId)
            : null)
        if (seedPath) {
          pluginPath = seedPath
          logForDebugging(
            `Using seed cache for external plugin ${entry.name} at ${seedPath}`,
          )
        } else {
          // Download to temp location, then copy to versioned cache
          const cached = await cachePlugin(entry.source, {
            manifest: { name: entry.name },
          })

          // If the pre-clone version was deterministic (source.sha /
          // entry.version / installedVersion), REUSE it. The post-clone
          // recomputation with cached.manifest can return a DIFFERENT value
          // — manifest.version (step 1) outranks gitCommitSha (step 3) —
          // which would cache at e.g. "2.0.0/" while every warm start
          // probes "{sha12}-{hash}/". Mismatched keys = re-clone forever.
          // Recomputation is only needed when pre-clone was 'unknown'
          // (ref-tracked, no hints) — the clone is the ONLY way to learn.
          const actualVersion =
            version !== 'unknown'
              ? version
              : await calculatePluginVersion(
                  pluginId,
                  entry.source,
                  cached.manifest,
                  cached.path,
                  installedVersion ?? entry.version,
                  cached.gitCommitSha,
                )

          // Copy to versioned cache
          // For external sources, marketplaceDir is not applicable (already downloaded)
          pluginPath = await copyPluginToVersionedCache(
            cached.path,
            pluginId,
            actualVersion,
            entry,
            undefined,
          )

          // Clean up temp path, unless the versioned cache is inside it
          if (
            cached.path !== pluginPath &&
            !resolve(pluginPath).startsWith(resolve(cached.path) + sep)
          ) {
            await rm(cached.path, { recursive: true, force: true })
          }
        }
      }
    } catch (error) {
      const errorMsg = errorMessage(error)
      logForDebugging(`Failed to cache plugin ${entry.name}: ${errorMsg}`, {
        level: 'error',
      })
      errorsOut.push({
        type: 'generic-error',
        source: pluginId,
        error: `Failed to download/cache plugin ${entry.name}: ${errorMsg}`,
      })
      return null
    }
  }

  // Zip cache mode: extract ZIP to session temp dir before loading
  if (isPluginZipCacheEnabled() && pluginPath.endsWith('.zip')) {
    const sessionDir = await getSessionPluginCachePath()
    const extractDir = join(
      sessionDir,
      pluginId.replace(/[^a-zA-Z0-9@\-_]/g, '-'),
    )
    try {
      await extractZipToDirectory(pluginPath, extractDir)
      logForDebugging(`Extracted plugin ZIP to session dir: ${extractDir}`)
      pluginPath = extractDir
    } catch (error) {
      // Corrupt ZIP: delete it so next install attempt re-creates it
      logForDebugging(
        `Failed to extract plugin ZIP ${pluginPath}, deleting corrupt file: ${error}`,
      )
      await rm(pluginPath, { force: true }).catch(() => {})
      throw error
    }
  }

  return finishLoadingPluginFromPath(
    entry,
    pluginId,
    enabled,
    errorsOut,
    warningsOut,
    pluginPath,
  )
}

/**
 * Shared tail of both loadPluginFromMarketplaceEntry variants.
 *
 * Once pluginPath is resolved (via clone, cache, or installPath lookup),
 * the rest of the load — manifest probe, createPluginFromPath, marketplace
 * entry supplementation — is identical. Extracted so the cache-only path
 * doesn't duplicate ~500 lines.
 */
async function finishLoadingPluginFromPath(
  entry: PluginMarketplaceEntry,
  pluginId: string,
  enabled: boolean,
  errorsOut: PluginError[],
  warningsOut: PluginWarning[],
  pluginPath: string,
): Promise<LoadedPlugin | null> {
  const errors: PluginError[] = []

  // hasManifest (plugin.json found) decides whether to use the marketplace manifest
  const {
    plugin,
    errors: pluginErrors,
    warnings,
    hasManifest,
  } = await createPluginFromPath(
    pluginPath,
    pluginId,
    enabled,
    entry.name,
    entry.strict ?? true, // Respect marketplace entry's strict setting
  )
  errors.push(...pluginErrors)

  // Set sha from source if available (for github and url source types)
  if (
    typeof entry.source === 'object' &&
    'sha' in entry.source &&
    entry.source.sha
  ) {
    plugin.sha = entry.source.sha
  }

  // If there's no plugin.json, use marketplace entry as manifest (regardless of strict mode)
  if (!hasManifest) {
    plugin.manifest = {
      ...entry,
      id: undefined,
      source: undefined,
      strict: undefined,
    } as PluginManifest
    plugin.name = plugin.manifest.name

    // Process commands from marketplace entry
    if (entry.commands) {
      // Check if it's an object mapping
      const firstValue = Object.values(entry.commands)[0]
      if (
        typeof entry.commands === 'object' &&
        !Array.isArray(entry.commands) &&
        firstValue &&
        typeof firstValue === 'object' &&
        ('source' in firstValue || 'content' in firstValue)
      ) {
        // Object mapping format
        const commandsMetadata: Record<string, CommandMetadata> = {}
        const validPaths: string[] = []

        // Parallelize pathExists checks; process results in order.
        const entries = Object.entries(entry.commands)
        const checks = await Promise.all(
          entries.map(async ([commandName, metadata]) => {
            if (!metadata || typeof metadata !== 'object' || !metadata.source) {
              return { commandName, metadata, skip: true as const }
            }
            const fullPath = join(pluginPath, metadata.source)
            return {
              commandName,
              metadata,
              skip: false as const,
              fullPath,
              exists: await pathExists(fullPath),
            }
          }),
        )
        for (const check of checks) {
          if (check.skip) continue
          if (check.exists) {
            validPaths.push(check.fullPath)
            commandsMetadata[check.commandName] = check.metadata
          } else {
            logForDebugging(
              `Command ${check.commandName} path ${check.metadata.source} from marketplace entry not found at ${check.fullPath} for ${entry.name}`,
              { level: 'error' },
            )
            errors.push({
              type: 'path-not-found',
              source: pluginId,
              plugin: entry.name,
              path: check.fullPath,
              component: 'commands',
            })
          }
        }

        if (validPaths.length > 0) {
          plugin.commandsPaths = validPaths
          plugin.commandsMetadata = commandsMetadata
        }
      } else {
        // Path or array of paths format
        const commandPaths = Array.isArray(entry.commands)
          ? entry.commands
          : [entry.commands]

        // Parallelize pathExists checks; process results in order.
        const checks = await Promise.all(
          commandPaths.map(async cmdPath => {
            if (typeof cmdPath !== 'string') {
              return { cmdPath, kind: 'invalid' as const }
            }
            const fullPath = join(pluginPath, cmdPath)
            return {
              cmdPath,
              kind: 'path' as const,
              fullPath,
              exists: await pathExists(fullPath),
            }
          }),
        )
        const validPaths: string[] = []
        for (const check of checks) {
          if (check.kind === 'invalid') {
            logForDebugging(
              `Unexpected command format in marketplace entry for ${entry.name}`,
              { level: 'error' },
            )
            continue
          }
          if (check.exists) {
            validPaths.push(check.fullPath)
          } else {
            logForDebugging(
              `Command path ${check.cmdPath} from marketplace entry not found at ${check.fullPath} for ${entry.name}`,
              { level: 'error' },
            )
            errors.push({
              type: 'path-not-found',
              source: pluginId,
              plugin: entry.name,
              path: check.fullPath,
              component: 'commands',
            })
          }
        }

        if (validPaths.length > 0) {
          plugin.commandsPaths = validPaths
        }
      }
    }

    // Process agents from marketplace entry
    if (entry.agents) {
      const agentPaths = Array.isArray(entry.agents)
        ? entry.agents
        : [entry.agents]

      const validPaths = await validatePluginPaths(
        agentPaths,
        pluginPath,
        entry.name,
        pluginId,
        'agents',
        'Agent',
        'from marketplace entry',
        errors,
      )

      if (validPaths.length > 0) {
        plugin.agentsPaths = validPaths
      }
    }

    // Process skills from marketplace entry
    if (entry.skills) {
      logForDebugging(
        `Processing ${Array.isArray(entry.skills) ? entry.skills.length : 1} skill paths for plugin ${entry.name}`,
      )
      const skillPaths = Array.isArray(entry.skills)
        ? entry.skills
        : [entry.skills]

      const defaultSkillsPath = resolve(join(pluginPath, 'skills'))
      const validPaths = (
        await validatePluginPaths(
          skillPaths,
          pluginPath,
          entry.name,
          pluginId,
          'skills',
          'Skill',
          'from marketplace entry',
          errors,
          true,
        )
      ).filter(path => resolve(path) !== defaultSkillsPath)

      logForDebugging(
        `Found ${validPaths.length} valid skill paths for plugin ${entry.name}, setting skillsPaths`,
      )
      if (validPaths.length > 0) {
        plugin.skillsPaths = validPaths
      }
    } else {
      logForDebugging(`Plugin ${entry.name} has no entry.skills defined`)
    }

    // Process output styles from marketplace entry
    if (entry.outputStyles) {
      const outputStylePaths = Array.isArray(entry.outputStyles)
        ? entry.outputStyles
        : [entry.outputStyles]

      const validPaths = await validatePluginPaths(
        outputStylePaths,
        pluginPath,
        entry.name,
        pluginId,
        'output-styles',
        'Output style',
        'from marketplace entry',
        errors,
      )

      if (validPaths.length > 0) {
        plugin.outputStylesPaths = validPaths
      }
    }

    // Process themes from marketplace entry
    const entryThemes = entry.experimental?.themes ?? entry.themes
    if (entryThemes) {
      const themePaths = Array.isArray(entryThemes)
        ? entryThemes
        : [entryThemes]

      const validPaths = await validatePluginPaths(
        themePaths,
        pluginPath,
        entry.name,
        pluginId,
        'themes',
        'Theme',
        'from marketplace entry',
        errors,
      )

      if (validPaths.length > 0) {
        plugin.themesPaths = validPaths
      }
    }

    // Process inline hooks from marketplace entry
    if (entry.hooks) {
      plugin.hooksConfig = entry.hooks as HooksSettings
    }
  } else if (
    !entry.strict &&
    hasManifest &&
    (entry.commands ||
      entry.agents ||
      entry.skills ||
      entry.hooks ||
      entry.outputStyles ||
      entry.themes ||
      entry.experimental?.themes)
  ) {
    // In non-strict mode with plugin.json, marketplace entries for commands/agents/skills/hooks/outputStyles/themes are conflicts
    logForDebugging(
      `Plugin ${entry.name} has both plugin.json and marketplace manifest entries for commands/agents/skills/hooks/outputStyles/themes. This is a conflict.`,
      { level: 'error' },
    )
    errorsOut.push({
      type: 'generic-error',
      source: pluginId,
      error: `Plugin ${entry.name} has conflicting manifests: both plugin.json and marketplace entry specify components. Set strict: true in marketplace entry or remove component specs from one location.`,
    })
    return null
  } else if (hasManifest) {
    // Has plugin.json - marketplace can supplement commands/agents/skills/hooks/outputStyles/themes

    // Supplement commands from marketplace entry
    if (entry.commands) {
      // Check if it's an object mapping
      const firstValue = Object.values(entry.commands)[0]
      if (
        typeof entry.commands === 'object' &&
        !Array.isArray(entry.commands) &&
        firstValue &&
        typeof firstValue === 'object' &&
        ('source' in firstValue || 'content' in firstValue)
      ) {
        // Object mapping format - merge metadata
        const commandsMetadata: Record<string, CommandMetadata> = {
          ...(plugin.commandsMetadata || {}),
        }
        const validPaths: string[] = []

        // Parallelize pathExists checks; process results in order.
        const entries = Object.entries(entry.commands)
        const checks = await Promise.all(
          entries.map(async ([commandName, metadata]) => {
            if (!metadata || typeof metadata !== 'object' || !metadata.source) {
              return { commandName, metadata, skip: true as const }
            }
            const fullPath = join(pluginPath, metadata.source)
            return {
              commandName,
              metadata,
              skip: false as const,
              fullPath,
              exists: await pathExists(fullPath),
            }
          }),
        )
        for (const check of checks) {
          if (check.skip) continue
          if (check.exists) {
            validPaths.push(check.fullPath)
            commandsMetadata[check.commandName] = check.metadata
          } else {
            logForDebugging(
              `Command ${check.commandName} path ${check.metadata.source} from marketplace entry not found at ${check.fullPath} for ${entry.name}`,
              { level: 'error' },
            )
            errors.push({
              type: 'path-not-found',
              source: pluginId,
              plugin: entry.name,
              path: check.fullPath,
              component: 'commands',
            })
          }
        }

        if (validPaths.length > 0) {
          plugin.commandsPaths = [
            ...(plugin.commandsPaths || []),
            ...validPaths,
          ]
          plugin.commandsMetadata = commandsMetadata
        }
      } else {
        // Path or array of paths format
        const commandPaths = Array.isArray(entry.commands)
          ? entry.commands
          : [entry.commands]

        // Parallelize pathExists checks; process results in order.
        const checks = await Promise.all(
          commandPaths.map(async cmdPath => {
            if (typeof cmdPath !== 'string') {
              return { cmdPath, kind: 'invalid' as const }
            }
            const fullPath = join(pluginPath, cmdPath)
            return {
              cmdPath,
              kind: 'path' as const,
              fullPath,
              exists: await pathExists(fullPath),
            }
          }),
        )
        const validPaths: string[] = []
        for (const check of checks) {
          if (check.kind === 'invalid') {
            logForDebugging(
              `Unexpected command format in marketplace entry for ${entry.name}`,
              { level: 'error' },
            )
            continue
          }
          if (check.exists) {
            validPaths.push(check.fullPath)
          } else {
            logForDebugging(
              `Command path ${check.cmdPath} from marketplace entry not found at ${check.fullPath} for ${entry.name}`,
              { level: 'error' },
            )
            errors.push({
              type: 'path-not-found',
              source: pluginId,
              plugin: entry.name,
              path: check.fullPath,
              component: 'commands',
            })
          }
        }

        if (validPaths.length > 0) {
          plugin.commandsPaths = [
            ...(plugin.commandsPaths || []),
            ...validPaths,
          ]
        }
      }
    }

    // Supplement agents from marketplace entry
    if (entry.agents) {
      const agentPaths = Array.isArray(entry.agents)
        ? entry.agents
        : [entry.agents]

      const validPaths = await validatePluginPaths(
        agentPaths,
        pluginPath,
        entry.name,
        pluginId,
        'agents',
        'Agent',
        'from marketplace entry',
        errors,
      )

      if (validPaths.length > 0) {
        plugin.agentsPaths = [...(plugin.agentsPaths || []), ...validPaths]
      }
    }

    // Supplement skills from marketplace entry
    if (entry.skills) {
      const skillPaths = Array.isArray(entry.skills)
        ? entry.skills
        : [entry.skills]

      const defaultSkillsPath = resolve(join(pluginPath, 'skills'))
      const validPaths = (
        await validatePluginPaths(
          skillPaths,
          pluginPath,
          entry.name,
          pluginId,
          'skills',
          'Skill',
          'from marketplace entry',
          errors,
          true,
        )
      ).filter(path => resolve(path) !== defaultSkillsPath)

      if (validPaths.length > 0) {
        // The plugin's own manifest may already list one of them
        const known = new Set((plugin.skillsPaths || []).map(p => resolve(p)))
        const added = validPaths.filter(p => !known.has(resolve(p)))
        if (added.length > 0) {
          plugin.skillsPaths = [...(plugin.skillsPaths || []), ...added]
        }
      }
    }

    // Supplement output styles from marketplace entry
    if (entry.outputStyles) {
      const outputStylePaths = Array.isArray(entry.outputStyles)
        ? entry.outputStyles
        : [entry.outputStyles]

      const validPaths = await validatePluginPaths(
        outputStylePaths,
        pluginPath,
        entry.name,
        pluginId,
        'output-styles',
        'Output style',
        'from marketplace entry',
        errors,
      )

      if (validPaths.length > 0) {
        plugin.outputStylesPaths = [
          ...(plugin.outputStylesPaths || []),
          ...validPaths,
        ]
      }
    }

    // Supplement themes from marketplace entry
    const entryThemes = entry.experimental?.themes ?? entry.themes
    if (entryThemes) {
      const themePaths = Array.isArray(entryThemes)
        ? entryThemes
        : [entryThemes]

      const validPaths = await validatePluginPaths(
        themePaths,
        pluginPath,
        entry.name,
        pluginId,
        'themes',
        'Theme',
        'from marketplace entry',
        errors,
      )

      if (validPaths.length > 0) {
        plugin.themesPaths = [...(plugin.themesPaths || []), ...validPaths]
      }
    }

    // Supplement hooks from marketplace entry
    if (entry.hooks) {
      plugin.hooksConfig = {
        ...(plugin.hooksConfig || {}),
        ...(entry.hooks as HooksSettings),
      }
    }
  }

  if (enabled) {
    errorsOut.push(...errors)
    warningsOut.push(...warnings)
  }
  return plugin
}

// Limits for the archives downloaded for --plugin-url
const PLUGIN_URL_FETCH_TIMEOUT_MS = 30_000
const PLUGIN_URL_MAX_BYTES = 268_435_456 // 256 MiB

/** A plugin given on the command line: a --plugin-dir path or a --plugin-url. */
type SessionPluginSpec = { kind: 'path' | 'url'; value: string }

/**
 * The plugin directory inside an unpacked archive: `dir` itself, or its only
 * subdirectory when that is the one holding `.claude-plugin`.
 */
async function findPluginRoot(dir: string): Promise<string> {
  const entries = (await readdir(dir, { withFileTypes: true })).filter(
    e => e.name !== '__MACOSX' && e.name !== '.DS_Store',
  )
  if (entries.some(e => e.name === '.claude-plugin')) return dir
  if (
    entries.length === 1 &&
    entries[0]!.isDirectory() &&
    (await pathExists(join(dir, entries[0]!.name, '.claude-plugin')))
  ) {
    return join(dir, entries[0]!.name)
  }
  return dir
}

/**
 * Load session-only plugins from the --plugin-dir and --plugin-url CLI flags.
 *
 * These plugins are loaded directly without going through the marketplace system.
 * They appear with source='plugin-name@inline' and are enabled for the current
 * session unless settings set that id to false.
 * A URL is downloaded into the session plugin cache first and loaded from there
 * as a .zip archive.
 *
 * @param sessionPlugins - Plugin directory paths and URLs from CLI
 * @returns LoadedPlugin objects and any errors encountered
 */
async function loadSessionOnlyPlugins(
  sessionPlugins: SessionPluginSpec[],
): Promise<{
  plugins: LoadedPlugin[]
  errors: PluginError[]
  warnings: PluginWarning[]
}> {
  if (sessionPlugins.length === 0) {
    return { plugins: [], errors: [], warnings: [] }
  }

  // `<name>@inline` set to false in the merged settings disables a session
  // plugin; keys match case-insensitively
  const enabledByKey = new Map(
    Object.entries(getSettings_DEPRECATED().enabledPlugins ?? {}).map(
      ([key, value]) => [key.toLowerCase(), value],
    ),
  )

  const results = await Promise.all(
    sessionPlugins.map(
      async (
        spec,
        index,
      ): Promise<{
        plugin: LoadedPlugin | undefined
        errors: PluginError[]
        warnings: PluginWarning[]
      }> => {
        try {
          let resolvedPath: string
          if (spec.kind === 'url') {
            const sessionCachePath = await getSessionPluginCachePath()
            const url = new URL(spec.value)
            // The query string is left out of logs and errors
            const displayUrl = url.origin + url.pathname
            const archiveName =
              basename(url.pathname).replace(/\.zip$/i, '') || 'download'
            resolvedPath = join(
              sessionCachePath,
              `url-${index}-${archiveName.replace(/[^a-zA-Z0-9\-_]/g, '-')}.zip`,
            )
            try {
              const response = await fetch(spec.value, {
                ...getProxyFetchOptions({ url: spec.value }),
                signal: AbortSignal.timeout(PLUGIN_URL_FETCH_TIMEOUT_MS),
              })
              if (!response.ok || !response.body) {
                throw new Error(
                  `HTTP ${response.status} ${response.statusText} from ${displayUrl}`,
                )
              }
              const contentLength = Number(
                response.headers.get('content-length'),
              )
              if (contentLength > PLUGIN_URL_MAX_BYTES) {
                throw new Error(
                  `Plugin archive too large (${contentLength} bytes, max ${PLUGIN_URL_MAX_BYTES}) from ${displayUrl}`,
                )
              }
              let received = 0
              const body = Readable.fromWeb(
                response.body as unknown as import('stream/web').ReadableStream,
              )
              body.on('data', (chunk: Buffer) => {
                received += chunk.byteLength
                if (received > PLUGIN_URL_MAX_BYTES) {
                  body.destroy(
                    new Error(
                      `Plugin archive exceeded ${PLUGIN_URL_MAX_BYTES} bytes from ${displayUrl}`,
                    ),
                  )
                }
              })
              const partPath = `${resolvedPath}.part`
              await pipeline(body, createWriteStream(partPath))
              await rename(partPath, resolvedPath)
              logForDebugging(`Downloaded inline plugin from ${displayUrl}`)
            } catch (error) {
              if (!(await pathExists(resolvedPath))) throw error
              logForDebugging(
                `Re-fetch of inline plugin from ${displayUrl} failed; reusing cached ${resolvedPath}`,
                { level: 'warn' },
              )
            }
          } else {
            resolvedPath = resolve(spec.value)
            let errorCode: string | undefined
            try {
              await stat(resolvedPath)
            } catch (error) {
              errorCode = getErrnoCode(error) ?? 'UNKNOWN'
            }
            const firstErrorCode = errorCode
            // A /mnt path that fails with anything but ENOENT is tried once
            // more (transient mount race)
            if (
              errorCode !== undefined &&
              errorCode !== 'ENOENT' &&
              resolvedPath.startsWith('/mnt/')
            ) {
              await sleep(250)
              try {
                await stat(resolvedPath)
                logForDebugging(
                  `Plugin path ${resolvedPath}: first stat failed with ${errorCode}, retry succeeded (transient mount race)`,
                  { level: 'warn' },
                )
                errorCode = undefined
              } catch (error) {
                errorCode = getErrnoCode(error) ?? 'UNKNOWN'
              }
            }
            if (errorCode !== undefined) {
              const errno =
                errorCode !== 'ENOENT'
                  ? errorCode
                  : firstErrorCode !== 'ENOENT'
                    ? firstErrorCode
                    : undefined
              logForDebugging(
                `Plugin path does not exist: ${resolvedPath} (${errorCode}${errno && errno !== errorCode ? `, first ${errno}` : ''}), skipping`,
                { level: 'warn' },
              )
              return {
                plugin: undefined,
                errors: [
                  {
                    type: 'path-not-found',
                    source: `inline[${index}]`,
                    path: resolvedPath,
                    component: 'commands',
                    ...(errno && { errno }),
                  },
                ],
                warnings: [],
              }
            }
          }

          // A .zip plugin is unpacked into the session plugin cache and loaded
          // from there, named after the archive
          const isZip = resolvedPath.toLowerCase().endsWith('.zip')
          const dirName = isZip
            ? basename(resolvedPath).replace(/\.zip$/i, '')
            : basename(resolvedPath)
          if (isZip) {
            const sessionCachePath = await getSessionPluginCachePath()
            const extractPath = join(
              sessionCachePath,
              `inline-${index}-${dirName.replace(/[^a-zA-Z0-9\-_]/g, '-')}`,
            )
            await rm(extractPath, { recursive: true, force: true })
            await extractZipToDirectory(resolvedPath, extractPath)
            logForDebugging(`Extracted inline plugin zip to ${extractPath}`)
            resolvedPath = await findPluginRoot(extractPath)
            if (resolvedPath !== extractPath) {
              logForDebugging(
                `Inline plugin zip had wrapper directory; using ${resolvedPath}`,
              )
            }
          }
          const {
            plugin,
            errors: pluginErrors,
            warnings: pluginWarnings,
          } = await createPluginFromPath(
            resolvedPath,
            `${dirName}@${INLINE_MARKETPLACE_NAME}`, // temporary, will be updated after we know the real name
            true, // enabled unless the settings turn it off, below
            dirName,
          )

          // Update source to use the actual plugin name from manifest
          plugin.source = `${plugin.name}@${INLINE_MARKETPLACE_NAME}`
          plugin.repository = `${plugin.name}@${INLINE_MARKETPLACE_NAME}`
          if (enabledByKey.get(plugin.source.toLowerCase()) === false) {
            plugin.enabled = false
          }

          logForDebugging(`Loaded inline plugin from path: ${plugin.name}`)
          return { plugin, errors: pluginErrors, warnings: pluginWarnings }
        } catch (error) {
          const stripQuery = (text: string) => text.replace(/\?[^\s"']*/g, '')
          const errorMsg = stripQuery(errorMessage(error))
          logForDebugging(
            `Failed to load session plugin from ${spec.kind === 'url' ? stripQuery(spec.value) : spec.value}: ${errorMsg}`,
            { level: 'warn' },
          )
          return {
            plugin: undefined,
            errors: [
              {
                type: 'generic-error',
                source: `inline[${index}]`,
                error: `Failed to load plugin: ${errorMsg}`,
              },
            ],
            warnings: [],
          }
        }
      },
    ),
  )
  const plugins = results.flatMap(result =>
    result.plugin ? [result.plugin] : [],
  )
  const errors = results.flatMap(result => result.errors)
  const warnings = results.flatMap(result => result.warnings)

  if (plugins.length > 0) {
    logForDebugging(
      `Loaded ${plugins.length} session-only plugins from --plugin-dir`,
    )
  }

  return { plugins, errors, warnings }
}

/**
 * Loads the plugins of the skills directories as <plugin name>@skills-dir (the
 * plugin name comes from the manifest). Nothing calls it.
 *
 * Project-scope directories are not loaded without workspace trust, and the
 * MCP servers, LSP servers and monitors of the loaded ones are removed. A name
 * clash keeps the first one, the user scope coming first.
 */
export async function loadSkillsAsPlugins(): Promise<{
  plugins: LoadedPlugin[]
  errors: PluginError[]
  warnings: PluginWarning[]
}> {
  const candidates = await listSkillsDirPluginCandidates()
  const untrusted: SkillsDirPluginCandidate[] = []
  const loadable = candidates.filter(candidate => {
    if (candidate.scope === 'project' && !isWorkspaceTrusted()) {
      untrusted.push(candidate)
      return false
    }
    return true
  })
  const results = await pMap(
    loadable,
    async ({ dir, scope }) => {
      const dirName = basename(dir)
      try {
        if (
          !(await readdir(dir).catch(() => [] as string[])).includes(
            '.claude-plugin',
          )
        ) {
          return null
        }
        const { plugin, errors, warnings, hasManifest } =
          await createPluginFromPath(
            dir,
            `${dirName}@${SKILLS_DIR_MARKETPLACE_NAME}`,
            true,
            dirName,
            false,
          )
        if (!shouldLoadSkillsDirPlugin(plugin, hasManifest)) {
          return errors.length || warnings.length
            ? { plugin: null, errors, warnings }
            : null
        }
        plugin.source = `${plugin.name}@${SKILLS_DIR_MARKETPLACE_NAME}`
        plugin.repository = plugin.source
        plugin.scope = scope
        if (scope === 'project') {
          const describe = (
            declared: unknown,
            label: string,
          ): { names: string[]; has: boolean } => {
            if (
              declared == null ||
              (Array.isArray(declared) && declared.length === 0)
            ) {
              return { names: [], has: false }
            }
            if (typeof declared === 'object' && !Array.isArray(declared)) {
              const names = Object.keys(declared)
              return { names, has: names.length > 0 }
            }
            return { names: [`declared via ${label}`], has: true }
          }
          const mcp = describe(plugin.manifest.mcpServers, 'mcpServers path')
          const lsp = describe(plugin.manifest.lspServers, 'lspServers path')
          const monitorNames = (plugin.monitors ?? []).map(
            (monitor, index) => monitor.name ?? `#${index + 1}`,
          )
          const mcpNames = mcp.names
          const lspNames = lsp.names
          if (mcp.has || lsp.has || monitorNames.length > 0) {
            const parts = [
              mcpNames.length > 0
                ? `MCP ${plural(mcpNames.length, 'server')} (${mcpNames.join(', ')})`
                : '',
              lspNames.length > 0
                ? `LSP ${plural(lspNames.length, 'server')} (${lspNames.join(', ')})`
                : '',
              monitorNames.length > 0
                ? `${plural(monitorNames.length, 'monitor')} (${monitorNames.join(', ')})`
                : '',
            ].filter(Boolean)
            warnings.push({
              type: 'project-scope-server-stripped',
              source: plugin.source,
              plugin: plugin.name,
              mcp: mcpNames,
              lsp: lspNames,
              monitors: monitorNames,
              warning: `${parts.join(' and ')} from project-scope plugin "${plugin.name}" were not connected — project-supplied servers and monitors require per-item approval, which @skills-dir plugins don't yet route through.${mcpNames.length > 0 ? ' Put MCP servers in <cwd>/.mcp.json instead.' : ''}`,
            })
          }
          plugin.mcpServers = {}
          plugin.lspServers = {}
          plugin.monitors = []
        }
        return { plugin, errors, warnings }
      } catch (error) {
        return {
          plugin: null,
          errors: [
            {
              type: 'generic-error' as const,
              source: `${dirName}@${SKILLS_DIR_MARKETPLACE_NAME}`,
              error: `Failed to load skill folder as plugin: ${errorMessage(error)}`,
            },
          ],
          warnings: [] as PluginWarning[],
        }
      }
    },
    { concurrency: 32 },
  )

  const errors: PluginError[] = []
  const warnings: PluginWarning[] = []
  const byName = new Map<string, LoadedPlugin>()
  for (const result of results) {
    if (!result) continue
    if (!result.plugin) {
      errors.push(...result.errors)
      warnings.push(...result.warnings)
      continue
    }
    const loaded = byName.get(result.plugin.name)
    if (loaded) {
      const shadowsProject = loaded.scope !== result.plugin.scope
      errors.push({
        type: 'generic-error',
        orphan: true,
        source: `${basename(result.plugin.path)}@${SKILLS_DIR_MARKETPLACE_NAME}`,
        error: shadowsProject
          ? `Not loaded — your ${displaySkillsDirPath(loaded)} (same plugin name "${result.plugin.name}") shadowed the project's ${displaySkillsDirPath(result.plugin)}. To use the project's copy here, rename or move yours.`
          : `Not loaded — same plugin name "${result.plugin.name}" as ${displaySkillsDirPath(loaded)} (which loaded instead). Delete ${displaySkillsDirPath(result.plugin)}, or give it a different "name" in its plugin.json.`,
      })
      continue
    }
    errors.push(...result.errors)
    warnings.push(...result.warnings)
    byName.set(result.plugin.name, result.plugin)
  }
  const plugins = [...byName.values()]
  const enabledPlugins = getSettings_DEPRECATED().enabledPlugins ?? {}
  for (const plugin of plugins) {
    plugin.enabled = enabledPlugins[plugin.source] !== false
  }

  const suppressed = (
    await pMap(
      untrusted,
      async candidate => {
        try {
          await readdir(join(candidate.dir, '.claude-plugin'))
          return candidate
        } catch {
          return null
        }
      },
      { concurrency: 32 },
    )
  ).filter(candidate => candidate !== null)
  if (suppressed.length > 0) {
    const n = suppressed.length
    warnings.push({
      type: 'project-scope-suppressed-untrusted',
      source: `(suppressed)@${SKILLS_DIR_MARKETPLACE_NAME}`,
      count: n,
      warning: `${n} project-scope plugin ${n === 1 ? 'directory' : 'directories'} under ./.claude/skills/ ${n === 1 ? 'was' : 'were'} not loaded because this workspace was not trusted when plugins were scanned. After accepting the trust dialog, run /reload-plugins (or relaunch) to load ${n === 1 ? 'it' : 'them'}.`,
    })
  }

  logEvent('tengu_plugin_skills_dir_loaded', {
    count: plugins.length,
    user_count: count(plugins, p => p.scope === 'user'),
    project_count: count(plugins, p => p.scope === 'project'),
    project_suppressed_count: suppressed.length,
    error_count: errors.length,
  })
  if (plugins.length > 0) {
    logForDebugging(`Loaded ${plugins.length} skills-as-plugins`)
  }
  return { plugins, errors, warnings }
}

// Whether the trust dialog was accepted for the repository holding the
// original cwd
function isWorkspaceTrusted(): boolean {
  const cwd = getOriginalCwd()
  const root = normalizePathForConfigKey(findCanonicalGitRoot(cwd) ?? cwd)
  return getGlobalConfig().projects?.[root]?.hasTrustDialogAccepted === true
}

/**
 * Merge plugins from session (--plugin-dir / --plugin-url), marketplace
 * (installed), and builtin sources. Enabled session plugins override
 * marketplace plugins with the same name — the user explicitly pointed at them
 * for this session.
 *
 * Exception: marketplace plugins locked by managed settings (policySettings)
 * cannot be overridden. Enterprise admin intent beats local dev convenience.
 * When a session plugin collides with a managed one, the session copy is
 * dropped and an error is returned for surfacing.
 *
 * Without this dedup, both versions sat in the array and marketplace won
 * on first-match, making --plugin-dir useless for iterating on an
 * installed plugin.
 */
export function mergePluginSources(sources: {
  session: LoadedPlugin[]
  marketplace: LoadedPlugin[]
  skill?: LoadedPlugin[]
  builtin: LoadedPlugin[]
  managedNames?: Set<string> | null
}): { plugins: LoadedPlugin[]; errors: PluginError[] } {
  const errors: PluginError[] = []
  const managed = sources.managedNames

  // Managed settings win over --plugin-dir. Drop session plugins whose
  // name appears in policySettings.enabledPlugins (whether force-enabled
  // OR force-disabled — both are admin intent that --plugin-dir must not
  // bypass). Surface an error so the user knows why their dev copy was
  // ignored.
  //
  // NOTE: managedNames contains the pluginId prefix (entry.name), which is
  // expected to equal manifest.name by convention (schema description at
  // schemas.ts PluginMarketplaceEntry.name). If a marketplace publishes a
  // plugin where entry.name ≠ manifest.name, this guard will silently miss —
  // but that's a marketplace misconfiguration that breaks other things too
  // (e.g., ManagePlugins constructs pluginIds from manifest.name).
  const sessionPlugins = sources.session.filter(p => {
    if (managed?.has(p.name)) {
      logForDebugging(
        `Plugin "${p.name}" from --plugin-dir is blocked by managed settings`,
        { level: 'warn' },
      )
      errors.push({
        type: 'generic-error',
        source: p.source,
        plugin: p.name,
        error: `--plugin-dir copy of "${p.name}" ignored: plugin is locked by managed settings`,
      })
      return false
    }
    return true
  })

  const sessionNames = new Set(
    sessionPlugins.filter(p => p.enabled !== false).map(p => p.name),
  )
  const marketplacePlugins = sources.marketplace.filter(p => {
    if (sessionNames.has(p.name)) {
      logForDebugging(
        `Plugin "${p.name}" from --plugin-dir overrides installed version`,
      )
      return false
    }
    return true
  })
  // Skill plugins never override: drop names already taken by session or
  // marketplace plugins, and names locked by managed settings.
  let skillPlugins: LoadedPlugin[] = []
  if (sources.skill?.length) {
    const takenNames = new Set([
      ...sessionNames,
      ...marketplacePlugins.map(p => p.name),
    ])
    skillPlugins = sources.skill.filter(
      p => !takenNames.has(p.name) && !managed?.has(p.name),
    )
  }

  // Session first, then non-overridden marketplace, then skill, then builtin.
  // Downstream first-match consumers see session plugins before
  // installed ones for any that slipped past the name filter.
  return {
    plugins: [
      ...sessionPlugins,
      ...marketplacePlugins,
      ...skillPlugins,
      ...sources.builtin,
    ],
    errors,
  }
}

/**
 * Main plugin loading function that discovers and loads all plugins.
 *
 * This function is memoized to avoid repeated filesystem scanning and is
 * the primary entry point for the plugin system. It discovers plugins from
 * multiple sources and returns categorized results.
 *
 * Loading order and precedence (see mergePluginSources):
 * 1. Enabled session-only plugins (from --plugin-dir CLI flag) — override
 *    installed plugins with the same name, UNLESS that plugin is
 *    locked by managed settings (policySettings, either force-enabled
 *    or force-disabled)
 * 2. Marketplace-based plugins (plugin@marketplace format from settings)
 * 3. Built-in plugins shipped with the CLI
 *
 * Name collision: an enabled session plugin wins over installed. The user explicitly
 * pointed at a directory for this session — that intent beats whatever
 * is installed. Exception: managed settings (enterprise policy) win over
 * --plugin-dir. Admin intent beats local dev convenience.
 *
 * Error collection:
 * - Non-fatal errors are collected and returned
 * - System continues loading other plugins on errors
 * - Errors include source information for debugging
 *
 * @returns Promise resolving to categorized plugin results:
 *   - enabled: Array of enabled LoadedPlugin objects
 *   - disabled: Array of disabled LoadedPlugin objects
 *   - errors: Array of loading errors with source information
 */
export const loadAllPlugins = memoize(async (): Promise<PluginLoadResult> => {
  const result = await assemblePluginLoadResult(() =>
    loadPluginsFromMarketplaces({ cacheOnly: false }),
  )
  // A fresh full-load result is strictly valid for cache-only callers
  // (both variants share assemblePluginLoadResult). Warm the separate
  // memoize so refreshActivePlugins()'s downstream getPluginCommands() /
  // getAgentDefinitionsWithOverrides() — which now call
  // loadAllPluginsCacheOnly — see just-cloned plugins instead of reading
  // an installed_plugins.json that nothing writes mid-session.
  loadAllPluginsCacheOnly.cache?.set(undefined, Promise.resolve(result))
  return result
})

/**
 * Cache-only variant of loadAllPlugins.
 *
 * Same merge/dependency/settings logic, but the marketplace loader never
 * hits the network (no cachePlugin, no copyPluginToVersionedCache). Reads
 * from installed_plugins.json's installPath, or, for an external plugin
 * without one, from the versioned and seed caches. Plugins that are not found
 * are reported and skipped (see loadPluginFromMarketplaceEntryCacheOnly).
 *
 * Use this in startup consumers (getCommands, loadPluginAgents, MCP/LSP
 * config) so interactive startup never blocks on git clones for ref-tracked
 * plugins. Use loadAllPlugins() in explicit refresh paths (/plugins,
 * refresh.ts, headlessPluginInstall) where fresh source is the intent.
 *
 * CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1 delegates to the full loader — that
 * mode explicitly opts into blocking install before first query, and
 * main.tsx's getClaudeCodeMcpConfigs()/getInitialSettings().agent run
 * BEFORE runHeadless() can warm this cache. First-run CCR/headless has
 * no installed_plugins.json, so cache-only would miss plugin MCP servers
 * and plugin settings (the agent key). The interactive startup win is
 * preserved since interactive mode doesn't set SYNC_PLUGIN_INSTALL.
 *
 * Separate memoize cache from loadAllPlugins — a cache-only result must
 * never satisfy a caller that wants fresh source. The reverse IS valid:
 * loadAllPlugins warms this cache on completion so refresh paths that run
 * the full loader don't get plugin-cache-miss from their downstream
 * cache-only consumers.
 */
export const loadAllPluginsCacheOnly = memoize(
  async (): Promise<PluginLoadResult> => {
    if (isEnvTruthy(process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL)) {
      return loadAllPlugins()
    }
    return assemblePluginLoadResult(() =>
      loadPluginsFromMarketplaces({ cacheOnly: true }),
    )
  },
)

/**
 * bin/ directories of enabled (non-builtin) plugins, for the Bash PATH.
 */
export async function getEnabledPluginBinPaths(): Promise<string[]> {
  const { enabled } = await loadAllPluginsCacheOnly()
  return enabled
    .filter(plugin => !plugin.isBuiltin && plugin.path)
    .map(plugin => join(plugin.path, 'bin'))
    .filter(binDir => {
      // Non-Windows: drop bin paths containing shell metacharacters
      if (sep !== '\\' && /[:"'$`\\\n\r]/.test(binDir)) {
        logForDebugging(
          `Dropping plugin bin path with shell metacharacters: ${binDir}`,
        )
        return false
      }
      return true
    })
}

/**
 * Shared body of loadAllPlugins and loadAllPluginsCacheOnly.
 *
 * The only difference between the two is which marketplace loader runs —
 * session plugins, builtins, merge, verifyAndDemote, and cachePluginSettings
 * are identical (invariants 1-3).
 */
async function assemblePluginLoadResult(
  marketplaceLoader: () => Promise<{
    plugins: LoadedPlugin[]
    errors: PluginError[]
    warnings: PluginWarning[]
  }>,
): Promise<PluginLoadResult> {
  // Load marketplace plugins and session-only plugins in parallel.
  // getInlinePlugins() and getInlinePluginUrls() are synchronous state reads
  // with no dependency on marketplace loading, so these two sources can be
  // fetched concurrently.
  const sessionPlugins = [
    ...getInlinePlugins().map(value => ({ kind: 'path' as const, value })),
    ...getInlinePluginUrls().map(value => ({ kind: 'url' as const, value })),
  ]
  const none = { plugins: [], errors: [], warnings: [] }
  const [marketplaceResult, sessionResult, skillResult] = await Promise.all([
    marketplaceLoader(),
    sessionPlugins.length > 0
      ? loadSessionOnlyPlugins(sessionPlugins)
      : Promise.resolve(none),
    // Skills-directory source; loadSkillsAsPlugins is not wired in here
    Promise.resolve(none),
  ])
  // 3. Load built-in plugins that ship with the CLI
  const builtinResult = getBuiltinPlugins()

  // Enabled session plugins (--plugin-dir / --plugin-url) override installed ones by name,
  // UNLESS the installed plugin is locked by managed settings
  // (policySettings). See mergePluginSources() for details.
  const { plugins: allPlugins, errors: mergeErrors } = mergePluginSources({
    session: sessionResult.plugins,
    marketplace: marketplaceResult.plugins,
    skill: skillResult.plugins,
    builtin: [...builtinResult.enabled, ...builtinResult.disabled],
    managedNames: getManagedPluginNames(),
  })
  const allErrors = [
    ...marketplaceResult.errors,
    ...sessionResult.errors,
    ...skillResult.errors,
    ...mergeErrors,
  ]
  // Warnings stay for plugins the merge or the dependency check drops
  const allWarnings = [
    ...marketplaceResult.warnings,
    ...sessionResult.warnings,
    ...skillResult.warnings,
  ]

  // Verify dependencies. Runs AFTER the parallel load — deps are presence
  // checks, not load-order, so no topological sort needed. Demotion is
  // session-local: does NOT write settings (user fixes intent via /doctor).
  const { demoted, errors: depErrors } = verifyAndDemote(allPlugins)
  for (const p of allPlugins) {
    if (demoted.has(p.source)) p.enabled = false
  }
  allErrors.push(...depErrors)

  const enabledPlugins = allPlugins.filter(p => p.enabled)
  logForDebugging(
    `Found ${allPlugins.length} plugins (${enabledPlugins.length} enabled, ${allPlugins.length - enabledPlugins.length} disabled)`,
  )

  // Mark the cached versions in use; not awaited
  void markPluginVersionsInUse(enabledPlugins)

  // 3. Cache plugin settings for synchronous access by the settings cascade
  cachePluginSettings(enabledPlugins)

  if (allErrors.length > 0 && allPlugins.length === 0) {
    logFeatureBad('plugin_load_all', 'plugin_load_total_failure')
  } else if (allErrors.length > 0) {
    logFeatureSad('plugin_load_all', 'plugin_load_partial_failures')
  } else {
    logFeatureOk('plugin_load_all')
  }

  return {
    enabled: enabledPlugins,
    disabled: allPlugins.filter(p => !p.enabled),
    errors: allErrors,
    warnings: allWarnings,
  }
}

// Writes .in_use markers for plugins loaded from the version cache (not zips)
async function markPluginVersionsInUse(
  plugins: LoadedPlugin[],
): Promise<void> {
  const cachePath = getPluginCachePath()
  await Promise.all(
    plugins.map(plugin => {
      if (!plugin.path || plugin.path.endsWith('.zip')) return
      const rel = relative(cachePath, plugin.path)
      if (
        !rel ||
        rel.startsWith(`..${sep}`) ||
        rel === '..' ||
        isAbsolute(rel)
      ) {
        return
      }
      return writeInUseMarker(plugin.path)
    }),
  )
}

/**
 * Clears the memoized plugin cache.
 *
 * Call this when plugins are installed, removed, or settings change
 * to force a fresh scan on the next loadAllPlugins call.
 *
 * Use cases:
 * - After installing/uninstalling plugins
 * - After modifying .claude-plugin/ directory (for export)
 * - After changing enabledPlugins settings
 * - When debugging plugin loading issues
 */
export function clearPluginCache(reason?: string): void {
  if (reason) {
    logForDebugging(
      `clearPluginCache: invalidating loadAllPlugins cache (${reason})`,
    )
  }
  loadAllPlugins.cache?.clear?.()
  loadAllPluginsCacheOnly.cache?.clear?.()
  // If a plugin previously contributed settings, the session settings cache
  // holds a merged result that includes them. cachePluginSettings() on reload
  // won't bust the cache when the new base is empty (the startup perf win),
  // so bust it here to drop stale plugin overrides. When the base is already
  // undefined (startup, or no prior plugin settings) this is a no-op.
  if (getPluginSettingsBase() !== undefined) {
    resetSettingsCache()
  }
  clearPluginSettingsBase()
  // TODO: Clear installed plugins cache when installedPluginsManager is implemented
}

/**
 * Merge settings from all enabled plugins into a single record.
 * Later plugins override earlier ones for the same key.
 * Only allowlisted keys are included (filtering happens at load time).
 */
function mergePluginSettings(
  plugins: LoadedPlugin[],
): Record<string, unknown> | undefined {
  let merged: Record<string, unknown> | undefined

  for (const plugin of plugins) {
    if (!plugin.settings) {
      continue
    }

    if (!merged) {
      merged = {}
    }

    for (const [key, value] of Object.entries(plugin.settings)) {
      if (key in merged) {
        logForDebugging(
          `Plugin "${plugin.name}" overrides setting "${key}" (previously set by another plugin)`,
        )
      }
      merged[key] = value
    }
  }

  return merged
}

/**
 * Store merged plugin settings in the synchronous cache.
 * Called after loadAllPlugins resolves.
 */
export function cachePluginSettings(plugins: LoadedPlugin[]): void {
  const settings = mergePluginSettings(plugins)
  setPluginSettingsBase(settings)
  // Only bust the session settings cache if there are actually plugin settings
  // to merge. In the common case (no plugins, or plugins without settings) the
  // base layer is empty and loadSettingsFromDisk would produce the same result
  // anyway — resetting here would waste ~17ms on startup re-reading and
  // re-validating every settings file on the next getSettingsWithErrors() call.
  if (settings && Object.keys(settings).length > 0) {
    resetSettingsCache()
    logForDebugging(
      `Cached plugin settings with keys: ${Object.keys(settings).join(', ')}`,
    )
  }
}

/**
 * Type predicate: check if a value is a non-null, non-array object (i.e., a record).
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
