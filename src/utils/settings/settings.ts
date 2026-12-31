import { feature } from 'bun:bundle'
import mergeWith from 'lodash-es/mergeWith.js'
import { dirname, join } from 'path'
import { z } from 'zod/v4'
import {
  getAllowedSettingSources,
  getFlagSettingsInline,
  getFlagSettingsPath,
  getOriginalCwd,
  getParentManagedSettings,
  getUseCoworkPlugins,
} from '../../bootstrap/state.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { logForDebugging } from '../debug.js'
import { isENOENT } from '../errors.js'
import { writeFileSyncAndFlush_DEPRECATED } from '../file.js'
import { readFileSync } from '../fileRead.js'
import { getFsImplementation, safeResolvePath } from '../fsOperations.js'
import { addFileGlobRuleToGitignore } from '../git/gitignore.js'
import { safeParseJSON } from '../json.js'
import { lazySchema } from '../lazySchema.js'
import { logError } from '../log.js'
import { getPlatform } from '../platform.js'
import { jsonStringify } from '../slowOperations.js'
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
  getPolicyHelperManagedSettings,
  getPolicyHelperWarnings,
  hasPolicyHelperOutput,
} from './policyHelper.js'
import {
  getSessionSettingsCache,
  isPluginSettingsBaseSet,
  resetSettingsCache,
  setSessionSettingsCache,
} from './settingsCache.js'
import {
  getAllPolicyTierSettings as getAllPolicyTierSettingsWith,
  getEnabledSettingSourcesWith,
  getPolicySettingsOrigin as getPolicySettingsOriginWith,
  getSettingsFilePathForSource as getSettingsFilePathForSourceWith,
  getSettingsForSource as getSettingsForSourceWith,
  getSettingsForSourceUncached,
  getSettingsRootPathForSource as getSettingsRootPathForSourceWith,
  getValidatedRemoteManagedSettings,
  getRelativeSettingsFilePathForSource,
  handleFileSystemError,
  loadManagedFileSettings as loadManagedFileSettingsWith,
  loadSettingsFromDisk,
  parseParentManagedSettings,
  parseSettingsFile,
  type PolicySettingsOrigin,
  type SettingsDeps,
} from './settingsCascade.js'
import { settingsChanged } from './settingsChanged.js'
import { type SettingsJson, SettingsSchema } from './types.js'
import type { SettingsWithErrors, ValidationError } from './validation.js'

export {
  getRelativeSettingsFilePathForSource,
  handleFileSystemError,
  keepRestrictiveFromParent,
  loadManagedFileSettingsFromDir,
  parseSettingsFile,
  parseSettingsFileUncached,
  settingsMergeCustomizer,
  shouldIncludeParentTier,
} from './settingsCascade.js'

// The session state and this machine's managed sources as the settings loader
// reads them, taken on each call
function createSettingsDeps(): SettingsDeps {
  const deps: SettingsDeps = {
    cwd: getOriginalCwd(),
    allowedSources: getAllowedSettingSources(),
    parentManaged: getParentManagedSettings(),
    flagInline: getFlagSettingsInline(),
    flagPath: getFlagSettingsPath(),
    coworkPlugins: getUseCoworkPlugins(),
    mdm: () => getMdmSettings(),
    hkcu: () => getHkcuSettings(),
    helper: () => getPolicyHelperManagedSettings(),
    helperWarnings: () => getPolicyHelperWarnings(),
    wslInherits: () => getWslInheritsWindowsSettings(),
  }
  deps.file = () => loadManagedFileSettingsWith(deps)
  return deps
}

export function getSettingsRootPathForSource(source: SettingSource): string {
  return getSettingsRootPathForSourceWith(source, createSettingsDeps())
}

export function getSettingsFilePathForSource(
  source: SettingSource,
): string | undefined {
  return getSettingsFilePathForSourceWith(source, createSettingsDeps())
}

export function parseRemoteManagedSettings(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  return getValidatedRemoteManagedSettings(createSettingsDeps())
}

/** Exported for testing. */
export function loadManagedFileSettings(): {
  settings: SettingsJson | null
  errors: ValidationError[]
} {
  return loadManagedFileSettingsWith(createSettingsDeps())
}

export function getSettingsForSource(
  source: SettingSource,
): SettingsJson | null {
  return getSettingsForSourceWith(source, createSettingsDeps())
}

export function getAllPolicyTierSettings(): SettingsJson[] {
  return getAllPolicyTierSettingsWith(createSettingsDeps())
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
  return getSettingsWithErrors().settings || {}
}

/**
 * @deprecated Use getInitialSettings() instead. This alias exists for backwards compatibility.
 */
export const getSettings_DEPRECATED = getInitialSettings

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
  profileCheckpoint('loadSettingsFromDisk_start')
  const result = loadSettingsFromDisk(createSettingsDeps())
  profileCheckpoint('loadSettingsFromDisk_end')
  setSessionSettingsCache(result)
  return result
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
 * The managed tier read without the policyHelper: the first of remote, MDM,
 * managed files, parent and HKCU that has settings. policyHelper's own config
 * is read from here.
 */
export function getBasePolicySettings(): SettingsJson | null {
  const deps = createSettingsDeps()
  const { settings: remote } = getValidatedRemoteManagedSettings(deps)
  if (remote) return remote
  const { settings: mdm } = getMdmPolicyTier()
  if (mdm) return mdm
  const { settings: file } = loadManagedFileSettings()
  if (file) return file
  const { settings: parent } = parseParentManagedSettings(deps)
  if (parent) return parent
  const hkcu = getHkcuSettings()
  return Object.keys(hkcu.settings).length > 0 ? hkcu.settings : null
}

/** Origin of getBasePolicySettings. */
export function getBasePolicySettingsOrigin(): Exclude<
  PolicySettingsOrigin,
  'helper'
> | null {
  const origin = getPolicySettingsOriginWith({
    ...createSettingsDeps(),
    helper: undefined,
  })
  return origin === 'helper' ? null : origin
}

/**
 * Get the origin of the highest-priority active policy settings source:
 * 'helper' when a policyHelper gave managedSettings, else the base origin.
 */
export function getPolicySettingsOrigin(): PolicySettingsOrigin | null {
  if (hasPolicyHelperOutput() && getPolicyHelperManagedSettings()) {
    return 'helper'
  }
  return getBasePolicySettingsOrigin()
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
  errors.push(...parseParentManagedSettings(createSettingsDeps()).errors)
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
    let existingSettings = getSettingsForSourceUncached(
      source,
      createSettingsDeps(),
    )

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
    logForDebugging(error.message, { level: 'error' })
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
    hard_deny: z.array(z.string()).optional(),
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
  | {
      allow?: string[]
      soft_deny?: string[]
      hard_deny?: string[]
      environment?: string[]
    }
  | undefined {
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    const schema = autoModeSettingsSchema()

    const allow: string[] = []
    const soft_deny: string[] = []
    const hard_deny: string[] = []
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
        if (result.data.hard_deny) hard_deny.push(...result.data.hard_deny)
        if (result.data.environment)
          environment.push(...result.data.environment)
      }
    }

    if (
      allow.length > 0 ||
      soft_deny.length > 0 ||
      hard_deny.length > 0 ||
      environment.length > 0
    ) {
      return {
        ...(allow.length > 0 && { allow }),
        ...(soft_deny.length > 0 && { soft_deny }),
        ...(hard_deny.length > 0 && { hard_deny }),
        ...(environment.length > 0 && { environment }),
      }
    }
  }
  return undefined
}

export function rawSettingsContainsKey(key: string): boolean {
  const deps = createSettingsDeps()
  for (const source of getEnabledSettingSourcesWith(deps)) {
    // Skip policySettings - we only care about user-configured settings
    if (source === 'policySettings') {
      continue
    }

    const filePath = getSettingsFilePathForSourceWith(source, deps)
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
