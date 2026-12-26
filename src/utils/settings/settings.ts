import { feature } from 'bun:bundle'
import mergeWith from 'lodash-es/mergeWith.js'
import pick from 'lodash-es/pick.js'
import { dirname, join, resolve } from 'path'
import { z } from 'zod/v4'
import {
  getFlagSettingsInline,
  getParentManagedSettings,
  getFlagSettingsPath,
  getOriginalCwd,
  getUseCoworkPlugins,
} from '../../bootstrap/state.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { getRemoteManagedSettingsSyncFromCache } from '../../services/remoteManagedSettings/syncCacheState.js'
import { uniq } from '../array.js'
import { logForDebugging } from '../debug.js'
import { logForDiagnosticsNoPII } from '../diagLogs.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from '../envUtils.js'
import { getErrnoCode, isENOENT } from '../errors.js'
import { writeFileSyncAndFlush_DEPRECATED } from '../file.js'
import { readFileSync } from '../fileRead.js'
import { getFsImplementation, safeResolvePath } from '../fsOperations.js'
import { addFileGlobRuleToGitignore } from '../git/gitignore.js'
import { safeParseJSON } from '../json.js'
import { lazySchema } from '../lazySchema.js'
import { logError } from '../log.js'
import { getPlatform } from '../platform.js'
import { clone, jsonStringify } from '../slowOperations.js'
import { profileCheckpoint } from '../startupProfiler.js'
import {
  type EditableSettingSource,
  getEnabledSettingSources,
  type SettingSource,
} from './constants.js'
import { markInternalWrite } from './internalWrites.js'
import { getManagedFilePath } from './managedPath.js'
import { WSL_MANAGED_SETTINGS_DIR } from './mdm/constants.js'
import {
  getHkcuSettings,
  getMdmSettings,
  getWslInheritsWindowsSettings,
} from './mdm/settings.js'
import {
  getCachedParsedFile,
  getCachedPolicyTierSettings,
  getCachedSettingsForSource,
  getPluginSettingsBase,
  getSessionSettingsCache,
  isPluginSettingsBaseSet,
  resetSettingsCache,
  setCachedParsedFile,
  setCachedPolicyTierSettings,
  setCachedSettingsForSource,
  setSessionSettingsCache,
} from './settingsCache.js'
import { settingsChanged } from './settingsChanged.js'
import { type SettingsJson, SettingsSchema } from './types.js'
import {
  filterInvalidSettingsEntries,
  formatZodError,
  type SettingsWithErrors,
  type ValidationError,
} from './validation.js'

/**
 * Get the path to the managed settings file based on the current platform
 */
function getManagedSettingsFilePath(): string {
  return join(getManagedFilePath(), 'managed-settings.json')
}

/**
 * Load file-based managed settings: managed-settings.json + managed-settings.d/*.json.
 *
 * managed-settings.json is merged first (lowest precedence / base), then drop-in
 * files are sorted alphabetically and merged on top (higher precedence, later
 * files win). This matches the systemd/sudoers drop-in convention: the base
 * file provides defaults, drop-ins customize. Separate teams can ship
 * independent policy fragments (e.g. 10-otel.json, 20-security.json) without
 * coordinating edits to a single admin-owned file.
 *
 * On WSL with wslInheritsWindowsSettings, the Windows directory is read first
 * and used alone when it holds any settings; otherwise /etc/claude-code is
 * used, with both directories' errors.
 *
 * Exported for testing.
 */
export function loadManagedFileSettings(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  if (getPlatform() === 'wsl' && getWslInheritsWindowsSettings()) {
    const windows = loadManagedFileSettingsFromDir(WSL_MANAGED_SETTINGS_DIR)
    if (windows.settings) return windows
    const local = loadManagedFileSettingsFromDir(getManagedFilePath())
    return {
      settings: local.settings,
      errors: [...windows.errors, ...local.errors],
    }
  }
  return loadManagedFileSettingsFromDir(getManagedFilePath())
}

// managed-settings.json merged with managed-settings.d/*.json in one directory
function loadManagedFileSettingsFromDir(dir: string): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const errors: ValidationError[] = []
  let merged: SettingsJson = {}
  let found = false

  const { settings, errors: baseErrors } = parseSettingsFile(
    join(dir, 'managed-settings.json'),
  )
  errors.push(...baseErrors)
  if (settings && Object.keys(settings).length > 0) {
    merged = mergeWith(merged, settings, settingsMergeCustomizer)
    found = true
  }

  const dropInDir = join(dir, 'managed-settings.d')
  try {
    const entries = getFsImplementation()
      .readdirSync(dropInDir)
      .filter(
        d =>
          (d.isFile() || d.isSymbolicLink()) &&
          d.name.endsWith('.json') &&
          !d.name.startsWith('.'),
      )
      .map(d => d.name)
      .sort()
    for (const name of entries) {
      const { settings, errors: fileErrors } = parseSettingsFile(
        join(dropInDir, name),
      )
      errors.push(...fileErrors)
      if (settings && Object.keys(settings).length > 0) {
        merged = mergeWith(merged, settings, settingsMergeCustomizer)
        found = true
      }
    }
  } catch (e) {
    const code = getErrnoCode(e)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      logError(e)
    }
  }

  // The inherit flag alone does not count as settings
  const { wslInheritsWindowsSettings: _, ...rest } = merged
  return {
    settings: found && Object.keys(rest).length > 0 ? merged : null,
    errors,
  }
}

/**
 * Check which file-based managed settings sources are present.
 * Used by /status to show "(file)", "(drop-ins)", or "(file + drop-ins)".
 * On WSL with wslInheritsWindowsSettings, the Windows directory is checked
 * first; the first directory with content wins.
 */
export function getManagedFileSettingsPresence(): {
  hasBase: boolean
  hasDropIns: boolean
} {
  const dirs = [getManagedFilePath()]
  if (getPlatform() === 'wsl' && getWslInheritsWindowsSettings()) {
    dirs.unshift(WSL_MANAGED_SETTINGS_DIR)
  }
  for (const dir of dirs) {
    const { settings: base } = parseSettingsFile(
      join(dir, 'managed-settings.json'),
    )
    const { wslInheritsWindowsSettings: _, ...baseRest } = base ?? {}
    const hasBase = Object.keys(baseRest).length > 0

    let hasDropIns = false
    try {
      const dropInDir = join(dir, 'managed-settings.d')
      hasDropIns = getFsImplementation()
        .readdirSync(dropInDir)
        .some(d => {
          if (
            !(d.isFile() || d.isSymbolicLink()) ||
            !d.name.endsWith('.json') ||
            d.name.startsWith('.')
          ) {
            return false
          }
          const { settings } = parseSettingsFile(join(dropInDir, d.name))
          const { wslInheritsWindowsSettings: _, ...rest } = settings ?? {}
          return Object.keys(rest).length > 0
        })
    } catch {
      // dir doesn't exist
    }

    if (hasBase || hasDropIns) return { hasBase, hasDropIns }
  }
  return { hasBase: false, hasDropIns: false }
}

/**
 * Handles file system errors appropriately
 * @param error The error to handle
 * @param path The file path that caused the error
 */
function handleFileSystemError(error: unknown, path: string): void {
  if (isENOENT(error)) {
    logForDebugging(
      `Broken symlink or missing file encountered for settings.json at path: ${path}`,
    )
  } else {
    logError(error)
  }
}

/**
 * Parses a settings file into a structured format
 * @param path The path to the permissions file
 * @param source The source of the settings (optional, for error reporting)
 * @returns Parsed settings data and validation errors
 */
export function parseSettingsFile(path: string): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const cached = getCachedParsedFile(path)
  if (cached) {
    // Clone so callers (e.g. mergeWith in getSettingsForSourceUncached,
    // updateSettingsForSource) can't mutate the cached entry.
    return {
      settings: cached.settings ? clone(cached.settings) : null,
      errors: cached.errors,
    }
  }
  const result = parseSettingsFileUncached(path)
  setCachedParsedFile(path, result)
  // Clone the first return too — the caller may mutate before
  // another caller reads the same cache entry.
  return {
    settings: result.settings ? clone(result.settings) : null,
    errors: result.errors,
  }
}

// The MDM tier (HKLM / macOS plist); null when it has no settings
function getMdmPolicyTier(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const mdmResult = getMdmSettings()
  return {
    settings:
      Object.keys(mdmResult.settings).length > 0 ? mdmResult.settings : null,
    errors: mdmResult.errors,
  }
}

/**
 * Remote managed settings from the sync cache, after filtering invalid
 * permission rules and unknown hook events and validating against the schema.
 * settings is null when the cache is empty, invalid, or empty after validation.
 */
function getValidatedRemoteManagedSettings(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const remoteSettings = getRemoteManagedSettingsSyncFromCache()
  if (!remoteSettings || Object.keys(remoteSettings).length === 0) {
    return { settings: null, errors: [] }
  }
  const data = clone(remoteSettings)
  const warnings = filterInvalidSettingsEntries(data, 'remote managed settings')
  const result = SettingsSchema().safeParse(data)
  if (!result.success) {
    return {
      settings: null,
      errors: [
        ...warnings,
        ...formatZodError(result.error, 'remote managed settings'),
      ],
    }
  }
  return {
    settings: Object.keys(result.data).length > 0 ? result.data : null,
    errors: warnings,
  }
}

/**
 * Managed settings handed down by an SDK parent process (--managed-settings),
 * filtered and validated against the schema.
 */
function parseParentManagedSettings(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const parentSettings = getParentManagedSettings()
  if (!parentSettings || Object.keys(parentSettings).length === 0) {
    return { settings: null, errors: [] }
  }
  const data = clone(parentSettings)
  const warnings = filterInvalidSettingsEntries(data, 'parent managed settings')
  const result = SettingsSchema().safeParse(data)
  if (!result.success) {
    return {
      settings: null,
      errors: [
        ...warnings,
        ...formatZodError(result.error, 'parent managed settings'),
      ],
    }
  }
  return Object.keys(result.data).length > 0
    ? { settings: result.data, errors: warnings }
    : { settings: null, errors: warnings }
}

/**
 * Parses inline settings set via the SDK (getFlagSettingsInline), filtering
 * invalid permission rules and unknown hook events before schema validation.
 */
function parseFlagSettingsInline(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const inlineSettings = getFlagSettingsInline()
  if (!inlineSettings) return { settings: null, errors: [] }
  const data = clone(inlineSettings)
  const warnings = filterInvalidSettingsEntries(data, 'SDK inline settings')
  const result = SettingsSchema().safeParse(data)
  if (!result.success) {
    return {
      settings: null,
      errors: [
        ...warnings,
        ...formatZodError(result.error, 'SDK inline settings'),
      ],
    }
  }
  return { settings: result.data, errors: warnings }
}

function parseSettingsFileUncached(path: string): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  try {
    const { resolvedPath } = safeResolvePath(getFsImplementation(), path)
    const content = readFileSync(resolvedPath)

    if (content.trim() === '') {
      return { settings: {}, errors: [] }
    }

    const data = clone(safeParseJSON(content, false))

    // Filter invalid permission rules and unknown hook events before schema
    // validation so one bad entry doesn't cause the entire settings file to
    // be rejected.
    const ruleWarnings = filterInvalidSettingsEntries(data, path)

    const result = SettingsSchema().safeParse(data)

    if (!result.success) {
      const errors = formatZodError(result.error, path)
      return { settings: null, errors: [...ruleWarnings, ...errors] }
    }

    return { settings: result.data, errors: ruleWarnings }
  } catch (error) {
    handleFileSystemError(error, path)
    return { settings: null, errors: [] }
  }
}

/**
 * Get the absolute path to the associated file root for a given settings source
 * (e.g. for $PROJ_DIR/.claude/settings.json, returns $PROJ_DIR)
 * @param source The source of the settings
 * @returns The root path of the settings file
 */
export function getSettingsRootPathForSource(source: SettingSource): string {
  switch (source) {
    case 'userSettings':
      return resolve(getClaudeConfigHomeDir())
    case 'policySettings':
    case 'projectSettings':
    case 'localSettings': {
      return resolve(getOriginalCwd())
    }
    case 'flagSettings': {
      const path = getFlagSettingsPath()
      return path ? dirname(resolve(path)) : resolve(getOriginalCwd())
    }
  }
}

/**
 * Get the user settings filename based on cowork mode.
 * Returns 'cowork_settings.json' when in cowork mode, 'settings.json' otherwise.
 *
 * Priority:
 * 1. Session state (set by CLI flag --cowork)
 * 2. Environment variable CLAUDE_CODE_USE_COWORK_PLUGINS
 * 3. Default: 'settings.json'
 */
function getUserSettingsFilePath(): string {
  if (
    getUseCoworkPlugins() ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_COWORK_PLUGINS)
  ) {
    return 'cowork_settings.json'
  }
  return 'settings.json'
}

export function getSettingsFilePathForSource(
  source: SettingSource,
): string | undefined {
  switch (source) {
    case 'userSettings':
      return join(
        getSettingsRootPathForSource(source),
        getUserSettingsFilePath(),
      )
    case 'projectSettings':
    case 'localSettings': {
      return join(
        getSettingsRootPathForSource(source),
        getRelativeSettingsFilePathForSource(source),
      )
    }
    case 'policySettings':
      return getManagedSettingsFilePath()
    case 'flagSettings': {
      return getFlagSettingsPath()
    }
  }
}

export function getRelativeSettingsFilePathForSource(
  source: 'projectSettings' | 'localSettings',
): string {
  switch (source) {
    case 'projectSettings':
      return join('.claude', 'settings.json')
    case 'localSettings':
      return join('.claude', 'settings.local.json')
  }
}

export function getSettingsForSource(
  source: SettingSource,
): SettingsJson | null {
  const cached = getCachedSettingsForSource(source)
  if (cached !== undefined) return cached
  const result = getSettingsForSourceUncached(source)
  setCachedSettingsForSource(source, result)
  return result
}

// The parent (--managed-settings) tier applies when there is no managed tier,
// or when the highest-priority one opts in
export function shouldIncludeParentTier(admin: SettingsJson | null): boolean {
  return !admin || admin.parentSettingsBehavior === 'merge'
}

// What the managed tiers set between them; decides which parent keys survive
type ManagedTierSummary = Pick<
  SettingsJson,
  | 'allowManagedPermissionRulesOnly'
  | 'forceLoginOrgUUID'
  | 'allowedMcpServers'
  | 'sandbox'
>

/**
 * The parent tier cut down to restrictions, plus the allow-lists the managed
 * tiers leave open; every other key is dropped.
 */
function filterParentSettings(
  parent: SettingsJson,
  managed: ManagedTierSummary,
): SettingsJson {
  const result: SettingsJson = {}
  if (parent.allowManagedHooksOnly === true) result.allowManagedHooksOnly = true
  if (parent.allowManagedMcpServersOnly === true) {
    result.allowManagedMcpServersOnly = true
  }
  if (parent.allowManagedPermissionRulesOnly === true) {
    result.allowManagedPermissionRulesOnly = true
  }
  const strictPluginOnly = parent.strictPluginOnlyCustomization
  if (
    strictPluginOnly === true ||
    (Array.isArray(strictPluginOnly) && strictPluginOnly.length > 0)
  ) {
    result.strictPluginOnlyCustomization = strictPluginOnly
  }
  if (parent.deniedMcpServers) {
    result.deniedMcpServers = parent.deniedMcpServers
  }
  if (managed.forceLoginOrgUUID === undefined && parent.forceLoginOrgUUID) {
    result.forceLoginOrgUUID = parent.forceLoginOrgUUID
  }
  if (managed.allowedMcpServers === undefined && parent.allowedMcpServers) {
    result.allowedMcpServers = parent.allowedMcpServers
  }
  if (parent.permissions) {
    const permissions: NonNullable<SettingsJson['permissions']> = pick(
      parent.permissions,
      ['deny', 'ask'],
    )
    if (parent.permissions.disableBypassPermissionsMode === 'disable') {
      permissions.disableBypassPermissionsMode = 'disable'
    }
    if (managed.allowManagedPermissionRulesOnly !== true) {
      const { allow, additionalDirectories } = parent.permissions
      if (allow && managed.sandbox?.network?.allowManagedDomainsOnly !== true) {
        permissions.allow = allow
      }
      if (additionalDirectories) {
        permissions.additionalDirectories = additionalDirectories
      }
    }
    if (Object.keys(permissions).length > 0) result.permissions = permissions
  }
  if (parent.sandbox) {
    const { network, filesystem } = parent.sandbox
    const sandbox: NonNullable<SettingsJson['sandbox']> = {}
    if (parent.sandbox.enabled === true) sandbox.enabled = true
    if (parent.sandbox.failIfUnavailable === true) {
      sandbox.failIfUnavailable = true
    }
    if (parent.sandbox.allowUnsandboxedCommands === false) {
      sandbox.allowUnsandboxedCommands = false
    }
    if (parent.sandbox.autoAllowBashIfSandboxed === false) {
      sandbox.autoAllowBashIfSandboxed = false
    }
    if (network) {
      const limits: NonNullable<typeof network> = pick(network, [
        'deniedDomains',
      ])
      if (network.allowManagedDomainsOnly === true) {
        limits.allowManagedDomainsOnly = true
      }
      if (
        managed.sandbox?.network?.allowManagedDomainsOnly !== true &&
        network.allowedDomains
      ) {
        limits.allowedDomains = network.allowedDomains
      }
      if (Object.keys(limits).length > 0) sandbox.network = limits
    }
    if (filesystem) {
      const limits: NonNullable<typeof filesystem> = pick(filesystem, [
        'denyRead',
        'denyWrite',
      ])
      if (filesystem.allowManagedReadPathsOnly === true) {
        limits.allowManagedReadPathsOnly = true
      }
      if (
        managed.sandbox?.filesystem?.allowManagedReadPathsOnly !== true &&
        filesystem.allowRead
      ) {
        limits.allowRead = filesystem.allowRead
      }
      if (Object.keys(limits).length > 0) sandbox.filesystem = limits
    }
    if (Object.keys(sandbox).length > 0) result.sandbox = sandbox
  }
  return result
}

/**
 * Settings of every managed tier that has content, highest priority first
 * (remote > HKLM/plist > file), followed by the parent tier's restrictions
 * when they apply. HKCU is not included.
 */
export function getAllPolicyTierSettings(): SettingsJson[] {
  const cached = getCachedPolicyTierSettings()
  if (cached !== undefined) return cached
  const tiers = collectPolicyTierSettings()
  setCachedPolicyTierSettings(tiers)
  return tiers
}

// Reads every managed source; parentSlice is what survives of the parent tier
function loadPolicyTiers(): {
  tiers: SettingsJson[]
  admin: SettingsJson | null
  parentSlice: SettingsJson | null
  errors: ValidationError[]
} {
  const errors: ValidationError[] = []
  const { settings: remoteSettings, errors: remoteErrors } =
    getValidatedRemoteManagedSettings()
  errors.push(...remoteErrors)
  const { settings: mdmSettings, errors: mdmErrors } = getMdmPolicyTier()
  errors.push(...mdmErrors)
  const { settings: fileSettings, errors: fileErrors } =
    loadManagedFileSettings()
  errors.push(...fileErrors)
  const { settings: parentSettings, errors: parentErrors } =
    parseParentManagedSettings()
  errors.push(...parentErrors)

  const tiers = [remoteSettings, mdmSettings, fileSettings].filter(
    t => t !== null,
  )
  const admin = tiers[0] ?? null
  const managed = {
    allowManagedPermissionRulesOnly:
      tiers.some(t => t.allowManagedPermissionRulesOnly === true) || undefined,
    forceLoginOrgUUID: tiers.find(t => t.forceLoginOrgUUID !== undefined)
      ?.forceLoginOrgUUID,
    allowedMcpServers: tiers.find(t => t.allowedMcpServers !== undefined)
      ?.allowedMcpServers,
    sandbox: {
      network: {
        allowManagedDomainsOnly:
          tiers.some(
            t => t.sandbox?.network?.allowManagedDomainsOnly === true,
          ) || undefined,
      },
      filesystem: {
        allowManagedReadPathsOnly:
          tiers.some(
            t => t.sandbox?.filesystem?.allowManagedReadPathsOnly === true,
          ) || undefined,
      },
    },
  }
  const parentSlice =
    parentSettings && shouldIncludeParentTier(admin)
      ? filterParentSettings(parentSettings, managed)
      : null
  return { tiers, admin, parentSlice, errors }
}

function collectPolicyTierSettings(): SettingsJson[] {
  const { tiers, parentSlice } = loadPolicyTiers()
  return parentSlice ? [...tiers, parentSlice] : tiers
}

/**
 * The policySettings layer: the highest-priority managed tier merged over the
 * parent tier's restrictions, or HKCU when there is neither.
 */
function loadPolicySettings(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const { admin, parentSlice, errors } = loadPolicyTiers()
  if (!admin && !parentSlice) {
    const hkcu = getHkcuSettings()
    return {
      settings: Object.keys(hkcu.settings).length > 0 ? hkcu.settings : null,
      errors: [...errors, ...hkcu.errors],
    }
  }
  return {
    settings: mergeWith(
      {},
      parentSlice ?? {},
      admin ?? {},
      settingsMergeCustomizer,
    ) as SettingsJson,
    errors,
  }
}

function getSettingsForSourceUncached(
  source: SettingSource,
): SettingsJson | null {
  if (source === 'policySettings') return loadPolicySettings().settings

  const settingsFilePath = getSettingsFilePathForSource(source)
  const { settings: fileSettings } = settingsFilePath
    ? parseSettingsFile(settingsFilePath)
    : { settings: null }

  // For flagSettings, merge in any inline settings set via the SDK
  if (source === 'flagSettings') {
    const { settings: inlineSettings } = parseFlagSettingsInline()
    if (inlineSettings) {
      return mergeWith(
        fileSettings || {},
        inlineSettings,
        settingsMergeCustomizer,
      ) as SettingsJson
    }
  }

  return fileSettings
}

/**
 * Get the origin of the highest-priority active policy settings source.
 * Uses "first source wins" — returns the first source that has content.
 * Priority: remote > plist/hklm > file (managed-settings.json) > parent > hkcu
 */
export function getPolicySettingsOrigin():
  | 'remote'
  | 'plist'
  | 'hklm'
  | 'file'
  | 'parent'
  | 'hkcu'
  | null {
  // 1. Remote (highest)
  if (getValidatedRemoteManagedSettings().settings) {
    return 'remote'
  }

  // 2. Admin-only MDM (HKLM / macOS plist)
  if (getMdmPolicyTier().settings) {
    return getPlatform() === 'macos' ? 'plist' : 'hklm'
  }

  // 3. managed-settings.json + managed-settings.d/ (file-based, requires admin)
  if (loadManagedFileSettings().settings) {
    return 'file'
  }

  // 4. SDK parent process (--managed-settings)
  if (parseParentManagedSettings().settings) {
    return 'parent'
  }

  // 5. HKCU (lowest — user-writable)
  const hkcu = getHkcuSettings()
  return Object.keys(hkcu.settings).length > 0 ? 'hkcu' : null
}

/**
 * Parse and validation errors from the managed settings sources on this
 * machine (MDM, managed-settings files, parent process, HKCU); remote managed
 * settings are not included.
 */
export function getPolicySettingsLoadErrors(): ValidationError[] {
  const errors: ValidationError[] = []
  errors.push(...getMdmSettings().errors)
  errors.push(...loadManagedFileSettings().errors)
  errors.push(...parseParentManagedSettings().errors)
  errors.push(...getHkcuSettings().errors)
  return errors
}

/**
 * Merges `settings` into the existing settings for `source` using lodash mergeWith.
 *
 * To delete a key from a record field (e.g. enabledPlugins, extraKnownMarketplaces),
 * set it to `undefined` — do NOT use `delete`. mergeWith only detects deletion when
 * the key is present with an explicit `undefined` value.
 */
export function updateSettingsForSource(
  source: EditableSettingSource,
  settings: SettingsJson,
): { error: Error | null } {
  if (
    (source as unknown) === 'policySettings' ||
    (source as unknown) === 'flagSettings'
  ) {
    return { error: null }
  }

  // Create the folder if needed
  const filePath = getSettingsFilePathForSource(source)
  if (!filePath) {
    return { error: null }
  }

  try {
    getFsImplementation().mkdirSync(dirname(filePath))

    // Try to get existing settings with validation. Bypass the per-source
    // cache — mergeWith below mutates its target (including nested refs),
    // and mutating the cached object would leak unpersisted state if the
    // write fails before resetSettingsCache().
    let existingSettings = getSettingsForSourceUncached(source)

    // If validation failed, check if file exists with a JSON syntax error
    if (!existingSettings) {
      let content: string | null = null
      try {
        content = readFileSync(filePath)
      } catch (e) {
        if (!isENOENT(e)) {
          throw e
        }
        // File doesn't exist — fall through to merge with empty settings
      }
      if (content !== null) {
        const rawData = safeParseJSON(content)
        if (rawData === null) {
          // JSON syntax error - return validation error instead of overwriting
          // safeParseJSON will already log the error, so we'll just return the error here
          return {
            error: new Error(
              `Invalid JSON syntax in settings file at ${filePath}`,
            ),
          }
        }
        if (rawData && typeof rawData === 'object') {
          existingSettings = rawData as SettingsJson
          logForDebugging(
            `Using raw settings from ${filePath} due to validation failure`,
          )
        }
      }
    }

    const updatedSettings = mergeWith(
      existingSettings || {},
      settings,
      (
        _objValue: unknown,
        srcValue: unknown,
        key: string | number | symbol,
        object: Record<string | number | symbol, unknown>,
      ) => {
        // Handle undefined as deletion
        if (srcValue === undefined && object && typeof key === 'string') {
          delete object[key]
          return undefined
        }
        // For arrays, always replace with the provided array
        // This puts the responsibility on the caller to compute the desired final state
        if (Array.isArray(srcValue)) {
          return srcValue
        }
        // For non-arrays, let lodash handle the default merge behavior
        return undefined
      },
    )

    // Mark this as an internal write before writing the file
    markInternalWrite(filePath)

    // Symlinks are followed for user settings and for files directly in the
    // user config directory; other project and local settings also refuse a
    // symlinked parent directory
    const isInUserConfigDir =
      dirname(filePath) === getSettingsRootPathForSource('userSettings')
    writeFileSyncAndFlush_DEPRECATED(
      filePath,
      jsonStringify(updatedSettings, null, 2) + '\n',
      {
        encoding: 'utf-8',
        allowSymlink: source === 'userSettings' || isInUserConfigDir,
        checkParentDir:
          (source === 'projectSettings' || source === 'localSettings') &&
          !isInUserConfigDir,
      },
    )

    // Invalidate the session cache since settings have been updated
    resetSettingsCache()

    if (source === 'localSettings') {
      // Okay to add to gitignore async without awaiting
      void addFileGlobRuleToGitignore(
        getRelativeSettingsFilePathForSource('localSettings'),
        getOriginalCwd(),
      )
    }
  } catch (e) {
    const error = new Error(
      `Failed to read raw settings from ${filePath}: ${e}`,
    )
    logError(error)
    return { error }
  }

  try {
    getSettingsWithErrors()
  } catch (error) {
    logError(error)
  }
  try {
    settingsChanged.emit(source)
  } catch (error) {
    for (const e of error instanceof AggregateError ? error.errors : [error])
      logError(e)
  }

  return { error: null }
}

/**
 * Custom merge function for arrays - concatenate and deduplicate
 */
function mergeArrays<T>(targetArray: T[], sourceArray: T[]): T[] {
  return uniq([...targetArray, ...sourceArray])
}

/**
 * Custom merge function for lodash mergeWith when merging settings.
 * Arrays are concatenated and deduplicated; other values use default lodash merge behavior.
 * Exported for testing.
 */
export function settingsMergeCustomizer(
  objValue: unknown,
  srcValue: unknown,
): unknown {
  if (Array.isArray(objValue) && Array.isArray(srcValue)) {
    return mergeArrays(objValue, srcValue)
  }
  // Return undefined to let lodash handle default merge behavior
  return undefined
}

/**
 * Get a list of setting keys from managed settings for logging purposes.
 * For certain nested settings (permissions, sandbox, hooks), expands to show
 * one level of nesting (e.g., "permissions.allow"). For other settings,
 * returns only the top-level key.
 *
 * @param settings The settings object to extract keys from
 * @returns Sorted array of key paths
 */
export function getManagedSettingsKeysForLogging(
  settings: SettingsJson,
): string[] {
  // Use .strip() to get only valid schema keys
  const validSettings = SettingsSchema().strip().parse(settings) as Record<
    string,
    unknown
  >
  const keysToExpand = ['permissions', 'sandbox', 'hooks']
  const allKeys: string[] = []

  // Define valid nested keys for each nested setting we expand
  const validNestedKeys: Record<string, Set<string>> = {
    permissions: new Set([
      'allow',
      'deny',
      'ask',
      'defaultMode',
      'disableBypassPermissionsMode',
      ...(feature('TRANSCRIPT_CLASSIFIER') ? ['disableAutoMode'] : []),
      'additionalDirectories',
    ]),
    sandbox: new Set([
      'enabled',
      'failIfUnavailable',
      'allowUnsandboxedCommands',
      'network',
      'filesystem',
      'ignoreViolations',
      'excludedCommands',
      'autoAllowBashIfSandboxed',
      'enableWeakerNestedSandbox',
      'enableWeakerNetworkIsolation',
      'ripgrep',
    ]),
    // For hooks, we use z.record with enum keys, so we validate separately
    hooks: new Set([
      'PreToolUse',
      'PostToolUse',
      'Notification',
      'UserPromptSubmit',
      'UserPromptExpansion',
      'SessionStart',
      'SessionEnd',
      'Stop',
      'SubagentStop',
      'PreCompact',
      'PostCompact',
      'TeammateIdle',
      'TaskCreated',
      'TaskCompleted',
    ]),
  }

  for (const key of Object.keys(validSettings)) {
    if (
      keysToExpand.includes(key) &&
      validSettings[key] &&
      typeof validSettings[key] === 'object'
    ) {
      // Expand nested keys for these special settings (one level deep only)
      const nestedObj = validSettings[key] as Record<string, unknown>
      const validKeys = validNestedKeys[key]

      if (validKeys) {
        for (const nestedKey of Object.keys(nestedObj)) {
          // Only include known valid nested keys
          if (validKeys.has(nestedKey)) {
            allKeys.push(`${key}.${nestedKey}`)
          }
        }
      }
    } else {
      // For other settings, just use the top-level key
      allKeys.push(key)
    }
  }

  return allKeys.sort()
}

// Flag to prevent infinite recursion when loading settings
let isLoadingSettings = false

/**
 * Load settings from disk without using cache
 * This is the original implementation that actually reads from files
 */
function loadSettingsFromDisk(): SettingsWithErrors {
  // Prevent recursive calls to loadSettingsFromDisk
  if (isLoadingSettings) {
    return { settings: {}, errors: [] }
  }

  const startTime = Date.now()
  profileCheckpoint('loadSettingsFromDisk_start')
  logForDiagnosticsNoPII('info', 'settings_load_started')

  isLoadingSettings = true
  try {
    // Start with plugin settings as the lowest priority base.
    // All file-based sources (user, project, local, flag, policy) override these.
    // Plugin settings only contain allowlisted keys (e.g., agent) that are valid SettingsJson fields.
    const pluginSettings = getPluginSettingsBase()
    let mergedSettings: SettingsJson = {}
    if (pluginSettings) {
      mergedSettings = mergeWith(
        mergedSettings,
        pluginSettings,
        settingsMergeCustomizer,
      )
    }
    const allErrors: ValidationError[] = []
    const seenErrors = new Set<string>()
    const seenFiles = new Set<string>()

    // Merge settings from each source in priority order with deep merging
    for (const source of getEnabledSettingSources()) {
      // policySettings: the highest-priority managed tier merged over the
      // parent tier's restrictions, or HKCU when there is neither
      if (source === 'policySettings') {
        const { settings: policySettings, errors: policyErrors } =
          loadPolicySettings()

        // Merge the policy settings into the settings chain
        if (policySettings) {
          mergedSettings = mergeWith(
            mergedSettings,
            policySettings,
            settingsMergeCustomizer,
          )
        }
        for (const error of policyErrors) {
          const errorKey = `${error.file}:${error.path}:${error.message}`
          if (!seenErrors.has(errorKey)) {
            seenErrors.add(errorKey)
            allErrors.push(error)
          }
        }

        continue
      }

      const filePath = getSettingsFilePathForSource(source)
      if (filePath) {
        const resolvedPath = resolve(filePath)

        // Skip if we've already loaded this file from another source
        if (!seenFiles.has(resolvedPath)) {
          seenFiles.add(resolvedPath)

          const { settings, errors } = parseSettingsFile(filePath)

          // Add unique errors (deduplication)
          for (const error of errors) {
            const errorKey = `${error.file}:${error.path}:${error.message}`
            if (!seenErrors.has(errorKey)) {
              seenErrors.add(errorKey)
              allErrors.push(error)
            }
          }

          if (settings) {
            mergedSettings = mergeWith(
              mergedSettings,
              settings,
              settingsMergeCustomizer,
            )
          }
        }
      }

      // For flagSettings, also merge any inline settings set via the SDK
      if (source === 'flagSettings') {
        const { settings: inlineSettings, errors } = parseFlagSettingsInline()
        for (const error of errors) {
          const errorKey = `${error.file}:${error.path}:${error.message}`
          if (!seenErrors.has(errorKey)) {
            seenErrors.add(errorKey)
            allErrors.push(error)
          }
        }
        if (inlineSettings) {
          mergedSettings = mergeWith(
            mergedSettings,
            inlineSettings,
            settingsMergeCustomizer,
          )
        }
      }
    }

    logForDiagnosticsNoPII('info', 'settings_load_completed', {
      duration_ms: Date.now() - startTime,
      source_count: seenFiles.size,
      error_count: allErrors.length,
    })

    return { settings: mergedSettings, errors: allErrors }
  } finally {
    isLoadingSettings = false
  }
}

/**
 * Get merged settings from all sources in priority order
 * Settings are merged from lowest to highest priority:
 * userSettings -> projectSettings -> localSettings -> policySettings
 *
 * This function returns a snapshot of settings at the time of call.
 * For React components, prefer using useSettings() hook for reactive updates
 * when settings change on disk.
 *
 * Uses session-level caching to avoid repeated file I/O.
 * Cache is invalidated when settings files change via resetSettingsCache().
 *
 * @returns Merged settings from all available sources (always returns at least empty object)
 */
export function getInitialSettings(): SettingsJson {
  const { settings } = getSettingsWithErrors()
  return settings || {}
}

/**
 * @deprecated Use getInitialSettings() instead. This alias exists for backwards compatibility.
 */
export const getSettings_DEPRECATED = getInitialSettings

/**
 * Reads a single key from the merged settings. Reports
 * tengu_plugin_settings_premature_read when the plugin settings base has not
 * been set yet.
 */
export function getSettingsAfterPluginLoad<K extends keyof SettingsJson>(
  key: K,
): SettingsJson[K] {
  if (!isPluginSettingsBaseSet()) {
    logEvent('tengu_plugin_settings_premature_read', {
      key: key as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  }
  const { settings } = getSettingsWithErrors()
  return (settings || {})[key]
}

export type SettingsWithSources = {
  effective: SettingsJson
  /** Ordered low-to-high priority — later entries override earlier ones. */
  sources: Array<{ source: SettingSource; settings: SettingsJson }>
}

/**
 * Get the effective merged settings alongside the raw per-source settings,
 * in merge-priority order. Only includes sources that are enabled and have
 * non-empty content.
 *
 * Always reads fresh from disk — resets the session cache so that `effective`
 * and `sources` are consistent even if the change detector hasn't fired yet.
 */
export function getSettingsWithSources(): SettingsWithSources {
  // Reset both caches so getSettingsForSource (per-source cache) and
  // getInitialSettings (session cache) agree on the current disk state.
  resetSettingsCache()
  const sources: SettingsWithSources['sources'] = []
  for (const source of getEnabledSettingSources()) {
    const settings = getSettingsForSource(source)
    if (settings && Object.keys(settings).length > 0) {
      sources.push({ source, settings })
    }
  }
  return { effective: getInitialSettings(), sources }
}

/**
 * The highest-priority enabled source whose settings define `key`, or null
 * when no source does.
 */
export function getEffectiveSettingSource<K extends keyof SettingsJson>(
  key: K,
): SettingSource | null {
  const sources = getEnabledSettingSources()
  for (let i = sources.length - 1; i >= 0; i--) {
    const source = sources[i]!
    if (getSettingsForSource(source)?.[key] !== undefined) return source
  }
  return null
}

/**
 * Get merged settings and validation errors from all sources
 * This function now uses session-level caching to avoid repeated file I/O.
 * Settings changes require Claude Code restart, so cache is valid for entire session.
 * @returns Merged settings and all validation errors encountered
 */
export function getSettingsWithErrors(): SettingsWithErrors {
  // Use cached result if available
  const cached = getSessionSettingsCache()
  if (cached !== null) {
    return cached
  }

  // Load from disk and cache the result
  const result = loadSettingsFromDisk()
  profileCheckpoint('loadSettingsFromDisk_end')
  setSessionSettingsCache(result)
  return result
}

/**
 * Check if any raw settings file contains a specific key, regardless of validation.
 * This is useful for detecting user intent even when settings validation fails.
 * For example, if a user set cleanupPeriodDays but has validation errors elsewhere,
 * we can detect they explicitly configured cleanup and skip cleanup rather than
 * falling back to defaults.
 */
/**
 * Returns true if any trusted settings source has accepted the bypass
 * permissions mode dialog. projectSettings is intentionally excluded —
 * a malicious project could otherwise auto-bypass the dialog (RCE risk).
 */
export function hasSkipDangerousModePermissionPrompt(): boolean {
  return !!(
    getSettingsForSource('userSettings')?.skipDangerousModePermissionPrompt ||
    getSettingsForSource('localSettings')?.skipDangerousModePermissionPrompt ||
    getSettingsForSource('flagSettings')?.skipDangerousModePermissionPrompt ||
    getSettingsForSource('policySettings')?.skipDangerousModePermissionPrompt
  )
}

/**
 * True when any enabled settings source sets isolatePeerMachines.
 */
export function hasIsolatePeerMachines(): boolean {
  return getEnabledSettingSources().some(
    source => getSettingsForSource(source)?.isolatePeerMachines === true,
  )
}

/**
 * Returns true if any trusted settings source has accepted the auto
 * mode opt-in dialog. projectSettings is intentionally excluded —
 * a malicious project could otherwise auto-bypass the dialog (RCE risk).
 */
export function hasAutoModeOptIn(): boolean {
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    // An admin who made auto the default mode via managed policy has already
    // consented on the users' behalf.
    if (getSettingsForSource('policySettings')?.permissions?.defaultMode === 'auto') {
      logForDebugging(
        '[auto-mode] hasAutoModeOptIn=true policy defaultMode=auto implies consent',
      )
      return true
    }
    const user = getSettingsForSource('userSettings')?.skipAutoPermissionPrompt
    const local =
      getSettingsForSource('localSettings')?.skipAutoPermissionPrompt
    const flag = getSettingsForSource('flagSettings')?.skipAutoPermissionPrompt
    const policy =
      getSettingsForSource('policySettings')?.skipAutoPermissionPrompt
    const result = !!(user || local || flag || policy)
    logForDebugging(
      `[auto-mode] hasAutoModeOptIn=${result} skipAutoPermissionPrompt: user=${user} local=${local} flag=${flag} policy=${policy}`,
    )
    return result
  }
  return false
}

/**
 * Returns whether plan mode should use auto mode semantics. Default true
 * (opt-out). Returns false if any trusted source explicitly sets false.
 * projectSettings is excluded so a malicious project can't control this.
 */
export function getUseAutoModeDuringPlan(): boolean {
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    return (
      getSettingsForSource('policySettings')?.useAutoModeDuringPlan !== false &&
      getSettingsForSource('flagSettings')?.useAutoModeDuringPlan !== false &&
      getSettingsForSource('userSettings')?.useAutoModeDuringPlan !== false &&
      getSettingsForSource('localSettings')?.useAutoModeDuringPlan !== false
    )
  }
  return true
}

// The autoMode section as read by getAutoModeConfig
const autoModeSettingsSchema = lazySchema(() =>
  z.object({
    allow: z.array(z.string()).optional(),
    soft_deny: z.array(z.string()).optional(),
    deny: z.array(z.string()).optional(),
    environment: z.array(z.string()).optional(),
  }),
)

/**
 * Returns the merged autoMode config from trusted settings sources.
 * Only available when TRANSCRIPT_CLASSIFIER is active; returns undefined otherwise.
 * projectSettings is intentionally excluded — a malicious project could
 * otherwise inject classifier allow/deny rules (RCE risk).
 */
export function getAutoModeConfig():
  | { allow?: string[]; soft_deny?: string[]; environment?: string[] }
  | undefined {
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    const schema = autoModeSettingsSchema()

    const allow: string[] = []
    const soft_deny: string[] = []
    const environment: string[] = []

    for (const source of [
      'userSettings',
      'localSettings',
      'flagSettings',
      'policySettings',
    ] as const) {
      const settings = getSettingsForSource(source)
      if (!settings) continue
      const result = schema.safeParse(
        (settings as Record<string, unknown>).autoMode,
      )
      if (result.success) {
        if (result.data.allow) allow.push(...result.data.allow)
        if (result.data.soft_deny) soft_deny.push(...result.data.soft_deny)
        if (process.env.USER_TYPE === 'ant') {
          if (result.data.deny) soft_deny.push(...result.data.deny)
        }
        if (result.data.environment)
          environment.push(...result.data.environment)
      }
    }

    if (allow.length > 0 || soft_deny.length > 0 || environment.length > 0) {
      return {
        ...(allow.length > 0 && { allow }),
        ...(soft_deny.length > 0 && { soft_deny }),
        ...(environment.length > 0 && { environment }),
      }
    }
  }
  return undefined
}

export function rawSettingsContainsKey(key: string): boolean {
  for (const source of getEnabledSettingSources()) {
    // Skip policySettings - we only care about user-configured settings
    if (source === 'policySettings') {
      continue
    }

    const filePath = getSettingsFilePathForSource(source)
    if (!filePath) {
      continue
    }

    try {
      const { resolvedPath } = safeResolvePath(getFsImplementation(), filePath)
      const content = readFileSync(resolvedPath)
      if (!content.trim()) {
        continue
      }

      const rawData = safeParseJSON(content, false)
      if (rawData && typeof rawData === 'object' && key in rawData) {
        return true
      }
    } catch (error) {
      // File not found is expected - not all settings files exist
      // Other errors (permissions, I/O) should be tracked
      handleFileSystemError(error, filePath)
    }
  }

  return false
}
