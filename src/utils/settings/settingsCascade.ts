/**
 * Reading settings: files, managed tiers and the merged result. Functions that
 * depend on where the managed sources come from, or on session state, take
 * them as `deps`; settings.ts builds them on each call.
 */

import mergeWith from 'lodash-es/mergeWith.js'
import pick from 'lodash-es/pick.js'
import { dirname, join, resolve } from 'path'
import { getRemoteManagedSettingsSyncFromCache } from '../../services/remoteManagedSettings/syncCacheState.js'
import { uniq } from '../array.js'
import { logForDebugging } from '../debug.js'
import { logForDiagnosticsNoPII } from '../diagLogs.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from '../envUtils.js'
import { getErrnoCode, isENOENT } from '../errors.js'
import { readFileSync } from '../fileRead.js'
import { getFsImplementation, safeResolvePath } from '../fsOperations.js'
import { safeParseJSON } from '../json.js'
import { getPlatform } from '../platform.js'
import { clone } from '../slowOperations.js'
import { SETTING_SOURCES, type SettingSource } from './constants.js'
import { getManagedFilePath } from './managedPath.js'
import { WSL_MANAGED_SETTINGS_DIR } from './mdm/constants.js'
import {
  getCachedParsedFile,
  getCachedPolicyTierSettings,
  getCachedSettingsForSource,
  getPluginSettingsBase,
  getSessionSettingsCache,
  resetSettingsCache,
  setCachedParsedFile,
  setCachedPolicyTierSettings,
  setCachedSettingsForSource,
  setSessionSettingsCache,
} from './settingsCache.js'
import type { SettingsWithSources } from './settings.js'
import { type SettingsJson, SettingsSchema } from './types.js'
import {
  filterInvalidSettingsEntries,
  formatZodError,
  type SettingsWithErrors,
  type ValidationError,
} from './validation.js'

type ManagedSourceResult = {
  settings: SettingsJson
  errors: ValidationError[]
}

/** The session state the loader reads and where the managed sources come from. */
export type SettingsDeps = {
  /**
   * Root of the policy, project and local settings, and of the flag settings
   * when no --settings path is given
   */
  cwd: string
  allowedSources: SettingSource[]
  /** --managed-settings handed down by an SDK parent process */
  parentManaged: Record<string, unknown> | null
  /** Inline settings set via the SDK */
  flagInline: Record<string, unknown> | null
  /** --settings file */
  flagPath: string | undefined
  coworkPlugins?: boolean
  mdm?: () => ManagedSourceResult
  hkcu?: () => ManagedSourceResult
  /** managedSettings output of the policyHelper */
  helper?: () => SettingsJson | null
  /** entries of that output that failed validation */
  helperWarnings?: () => ValidationError[]
  wslInherits?: () => boolean
  file?: () => {
    settings: SettingsJson | null
    errors: ValidationError[]
  }
  remote?: () => SettingsJson | null
}

export type PolicySettingsOrigin =
  | 'helper'
  | 'remote'
  | 'plist'
  | 'hklm'
  | 'file'
  | 'parent'
  | 'hkcu'

/**
 * The deps' allowed sources plus flag and policy settings, in SETTING_SOURCES
 * order.
 */
export function getEnabledSettingSourcesWith(
  deps: SettingsDeps,
): SettingSource[] {
  const enabled = new Set<SettingSource>(deps.allowedSources)
  enabled.add('flagSettings')
  enabled.add('policySettings')
  return SETTING_SOURCES.filter(source => enabled.has(source))
}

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
 */
export function loadManagedFileSettings(deps: SettingsDeps): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  if (getPlatform() === 'wsl' && deps.wslInherits?.()) {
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
export function loadManagedFileSettingsFromDir(dir: string): {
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
      logForDebugging(`managed-settings.d read failed: ${e}`, {
        level: 'error',
      })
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
 * Handles file system errors appropriately
 * @param error The error to handle
 * @param path The file path that caused the error
 */
export function handleFileSystemError(error: unknown, path: string): void {
  if (isENOENT(error)) {
    logForDebugging(
      `Broken symlink or missing file encountered for settings.json at path: ${path}`,
    )
  } else {
    logForDebugging(`settings file read failed at ${path}: ${error}`, {
      level: 'error',
    })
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
function getMdmPolicyTier(deps: SettingsDeps): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  if (!deps.mdm) return { settings: null, errors: [] }
  const mdmResult = deps.mdm()
  return {
    settings:
      Object.keys(mdmResult.settings).length > 0 ? mdmResult.settings : null,
    errors: mdmResult.errors,
  }
}

/**
 * Remote managed settings (deps.remote, or the sync cache), after filtering
 * invalid permission rules and unknown hook events and validating against the
 * schema. settings is null when they are empty, invalid, or empty after
 * validation.
 */
export function getValidatedRemoteManagedSettings(deps?: SettingsDeps): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const remoteSettings = deps?.remote
    ? deps.remote()
    : getRemoteManagedSettingsSyncFromCache()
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
export function parseParentManagedSettings(deps: SettingsDeps): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const parentSettings = deps.parentManaged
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
 * Parses inline settings set via the SDK (deps.flagInline), filtering invalid
 * permission rules and unknown hook events before schema validation.
 */
export function parseInlineFlagSettings(deps: SettingsDeps): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const inlineSettings = deps.flagInline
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

export function parseSettingsFileUncached(path: string): {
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
export function getSettingsRootPathForSource(
  source: SettingSource,
  deps: SettingsDeps,
): string {
  switch (source) {
    case 'userSettings':
      return resolve(getClaudeConfigHomeDir())
    case 'policySettings':
    case 'projectSettings':
    case 'localSettings': {
      return resolve(deps.cwd)
    }
    case 'flagSettings':
      return deps.flagPath
        ? dirname(resolve(deps.flagPath))
        : resolve(deps.cwd)
  }
}

/**
 * Get the user settings filename based on cowork mode.
 * Returns 'cowork_settings.json' when in cowork mode, 'settings.json' otherwise.
 *
 * Priority:
 * 1. deps.coworkPlugins (session state set by CLI flag --cowork)
 * 2. Environment variable CLAUDE_CODE_USE_COWORK_PLUGINS
 * 3. Default: 'settings.json'
 */
function getUserSettingsFilePath(deps: SettingsDeps): string {
  if (
    deps.coworkPlugins ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_COWORK_PLUGINS)
  ) {
    return 'cowork_settings.json'
  }
  return 'settings.json'
}

export function getSettingsFilePathForSource(
  source: SettingSource,
  deps: SettingsDeps,
): string | undefined {
  switch (source) {
    case 'userSettings':
      return join(
        getSettingsRootPathForSource(source, deps),
        getUserSettingsFilePath(deps),
      )
    case 'projectSettings':
    case 'localSettings': {
      return join(
        getSettingsRootPathForSource(source, deps),
        getRelativeSettingsFilePathForSource(source),
      )
    }
    case 'policySettings':
      return getManagedSettingsFilePath()
    case 'flagSettings': {
      return deps.flagPath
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
  deps: SettingsDeps,
): SettingsJson | null {
  const cached = getCachedSettingsForSource(source)
  if (cached !== undefined) return cached
  const result = getSettingsForSourceUncached(source, deps)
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
export function keepRestrictiveFromParent(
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
 * when they apply. HKCU is not included. A policyHelper's managedSettings
 * replaces all of these.
 */
export function getAllPolicyTierSettings(deps: SettingsDeps): SettingsJson[] {
  const cached = getCachedPolicyTierSettings()
  if (cached !== undefined) return cached
  const tiers = collectPolicyTierSettings(deps)
  setCachedPolicyTierSettings(tiers)
  return tiers
}

/**
 * Get the origin of the highest-priority active policy settings source.
 * Uses "first source wins" — returns the first source that has content.
 * Priority: helper > remote > plist/hklm > file (managed-settings.json) >
 * parent > hkcu
 */
export function getPolicySettingsOrigin(
  deps: SettingsDeps,
): PolicySettingsOrigin | null {
  // 0. policyHelper output replaces every other source
  if (deps.helper?.()) {
    return 'helper'
  }

  // 1. Remote (highest)
  if (getValidatedRemoteManagedSettings(deps).settings) {
    return 'remote'
  }

  // 2. Admin-only MDM (HKLM / macOS plist)
  if (getMdmPolicyTier(deps).settings) {
    return getPlatform() === 'macos' ? 'plist' : 'hklm'
  }

  // 3. managed-settings.json + managed-settings.d/ (file-based, requires admin)
  if ((deps.file?.() ?? loadManagedFileSettings(deps)).settings) {
    return 'file'
  }

  // 4. SDK parent process (--managed-settings)
  if (parseParentManagedSettings(deps).settings) {
    return 'parent'
  }

  // 5. HKCU (lowest — user-writable)
  const hkcu = deps.hkcu?.()
  return hkcu && Object.keys(hkcu.settings).length > 0 ? 'hkcu' : null
}

// Reads every managed source; parentSlice is what survives of the parent tier
function loadPolicyTiers(deps: SettingsDeps): {
  tiers: SettingsJson[]
  admin: SettingsJson | null
  parentSlice: SettingsJson | null
  errors: ValidationError[]
} {
  const errors: ValidationError[] = []
  const { settings: remoteSettings, errors: remoteErrors } =
    getValidatedRemoteManagedSettings(deps)
  errors.push(...remoteErrors)
  const { settings: mdmSettings, errors: mdmErrors } = getMdmPolicyTier(deps)
  errors.push(...mdmErrors)
  const { settings: fileSettings, errors: fileErrors } =
    deps.file?.() ?? loadManagedFileSettings(deps)
  errors.push(...fileErrors)
  const { settings: parentSettings, errors: parentErrors } =
    parseParentManagedSettings(deps)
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
      ? keepRestrictiveFromParent(parentSettings, managed)
      : null
  return { tiers, admin, parentSlice, errors }
}

function collectPolicyTierSettings(deps: SettingsDeps): SettingsJson[] {
  const helperSettings = deps.helper?.()
  if (helperSettings) return [helperSettings]
  const { tiers, parentSlice } = loadPolicyTiers(deps)
  return parentSlice ? [...tiers, parentSlice] : tiers
}

/**
 * The policySettings layer: a policyHelper's managedSettings alone when it gave
 * one. Otherwise the highest-priority managed tier merged over the parent
 * tier's restrictions, or HKCU when there is neither.
 */
function loadPolicySettings(deps: SettingsDeps): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  const helperSettings = deps.helper?.()
  if (helperSettings) {
    return { settings: helperSettings, errors: deps.helperWarnings?.() ?? [] }
  }
  const { admin, parentSlice, errors } = loadPolicyTiers(deps)
  if (!admin && !parentSlice) {
    const hkcu = deps.hkcu?.()
    if (hkcu && Object.keys(hkcu.settings).length > 0) {
      return { settings: hkcu.settings, errors: [...errors, ...hkcu.errors] }
    }
    return { settings: null, errors: [...errors, ...(hkcu?.errors ?? [])] }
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

export function getSettingsForSourceUncached(
  source: SettingSource,
  deps: SettingsDeps,
): SettingsJson | null {
  if (source === 'policySettings') return loadPolicySettings(deps).settings

  const settingsFilePath = getSettingsFilePathForSource(source, deps)
  const { settings: fileSettings } = settingsFilePath
    ? parseSettingsFile(settingsFilePath)
    : { settings: null }

  // For flagSettings, merge in any inline settings set via the SDK
  if (source === 'flagSettings') {
    const { settings: inlineSettings } = parseInlineFlagSettings(deps)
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

// Flag to prevent infinite recursion when loading settings
let isLoadingSettings = false

/**
 * Load settings from disk without using cache
 * This is the original implementation that actually reads from files
 */
export function loadSettingsFromDisk(deps: SettingsDeps): SettingsWithErrors {
  // Prevent recursive calls to loadSettingsFromDisk
  if (isLoadingSettings) {
    return { settings: {}, errors: [] }
  }

  const startTime = Date.now()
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
    for (const source of getEnabledSettingSourcesWith(deps)) {
      // policySettings: a policyHelper's managedSettings, else the
      // highest-priority managed tier merged over the parent tier's
      // restrictions, or HKCU when there is neither
      if (source === 'policySettings') {
        const { settings: policySettings, errors: policyErrors } =
          loadPolicySettings(deps)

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

      const filePath = getSettingsFilePathForSource(source, deps)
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
        const { settings: inlineSettings, errors } =
          parseInlineFlagSettings(deps)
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
 * Merged settings and validation errors, through the session cache. The cache
 * is shared whatever the deps are.
 */
export function getSettingsWithErrors(deps: SettingsDeps): SettingsWithErrors {
  const cached = getSessionSettingsCache()
  if (cached !== null) {
    return cached
  }
  const result = loadSettingsFromDisk(deps)
  setSessionSettingsCache(result)
  return result
}

export function getInitialSettings(deps: SettingsDeps): SettingsJson {
  const { settings } = getSettingsWithErrors(deps)
  return settings || {}
}

/**
 * The effective settings and each enabled source's raw settings, read fresh
 * from disk.
 */
export function getSettingsWithSources(
  deps: SettingsDeps,
): SettingsWithSources {
  resetSettingsCache()
  const sources: SettingsWithSources['sources'] = []
  for (const source of getEnabledSettingSourcesWith(deps)) {
    const settings = getSettingsForSource(source, deps)
    if (settings && Object.keys(settings).length > 0) {
      sources.push({ source, settings })
    }
  }
  return { effective: getInitialSettings(deps), sources }
}

/**
 * The highest-priority enabled source whose settings define `key`, or null
 * when no source does.
 */
export function getEffectiveSettingSource<K extends keyof SettingsJson>(
  key: K,
  deps: SettingsDeps,
): SettingSource | null {
  const sources = getEnabledSettingSourcesWith(deps)
  for (let i = sources.length - 1; i >= 0; i--) {
    const source = sources[i]!
    if (getSettingsForSource(source, deps)?.[key] !== undefined) return source
  }
  return null
}
