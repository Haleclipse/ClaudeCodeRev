/**
 * Loading of the settings command line flags (`--settings`,
 * `--managed-settings`, `--setting-sources`), before the main program runs.
 */

import { readFileSync } from 'fs'
import {
  setAllowedSettingSources,
  setFlagSettingsPath,
  setParentManagedSettings,
} from '../../bootstrap/state.js'
import { cliError } from '../../cli/exit.js'
import { eagerParseCliFlag } from '../cliArgs.js'
import { logForDebugging } from '../debug.js'
import { errorMessage, isENOENT } from '../errors.js'
import { getFsImplementation, safeResolvePath } from '../fsOperations.js'
import { safeParseJSON } from '../json.js'
import { writeFileSync_DEPRECATED } from '../slowOperations.js'
import { profileCheckpoint } from '../startupProfiler.js'
import { recordRemoteStartupPhase } from '../telemetry/remoteStartupTiming.js'
import { generateTempFilePath } from '../tempfile.js'
import { parseSettingSourcesFlag } from './constants.js'
import { resetSettingsCache } from './settingsCache.js'

export function loadSettingsFromFlag(settingsFile: string): void {
  try {
    const trimmedSettings = settingsFile.trim()
    const looksLikeJson =
      trimmedSettings.startsWith('{') && trimmedSettings.endsWith('}')

    let settingsPath: string

    if (looksLikeJson) {
      // It's a JSON string - validate and create temp file
      const parsedJson = safeParseJSON(trimmedSettings)
      if (!parsedJson) {
        return cliError('Error: Invalid JSON provided to --settings')
      }

      // Create a temporary file and write the JSON to it.
      // Use a content-hash-based path instead of random UUID to avoid
      // busting the Anthropic API prompt cache. The settings path ends up
      // in the Bash tool's sandbox denyWithinAllow list, which is part of
      // the tool description sent to the API. A random UUID per subprocess
      // changes the tool description on every query() call, invalidating
      // the cache prefix and causing a 12x input token cost penalty.
      // The content hash ensures identical settings produce the same path
      // across process boundaries (each SDK query() spawns a new process).
      settingsPath = generateTempFilePath('claude-settings', '.json', {
        contentHash: trimmedSettings,
      })
      writeFileSync_DEPRECATED(settingsPath, trimmedSettings, 'utf8')
    } else {
      // It's a file path - resolve and validate by attempting to read
      const { resolvedPath: resolvedSettingsPath } = safeResolvePath(
        getFsImplementation(),
        settingsFile,
      )
      try {
        readFileSync(resolvedSettingsPath, 'utf8')
      } catch (e) {
        if (isENOENT(e)) {
          return cliError(`Error: Settings file not found: ${resolvedSettingsPath}`)
        }
        throw e
      }
      settingsPath = resolvedSettingsPath
    }

    setFlagSettingsPath(settingsPath)
    resetSettingsCache()
  } catch (error) {
    if (error instanceof Error) {
      logForDebugging(`Error processing --settings: ${errorMessage(error)}`, {
        level: 'error',
      })
    }
    return cliError(`Error processing settings: ${errorMessage(error)}`)
  }
}

// Policy-tier settings handed down by the parent process
export function loadManagedSettingsFromFlag(managedSettingsArg: string): void {
  const parsedJson = safeParseJSON(managedSettingsArg.trim(), false)
  if (
    !parsedJson ||
    typeof parsedJson !== 'object' ||
    Array.isArray(parsedJson)
  ) {
    logForDebugging('--managed-settings ignored: invalid JSON object', {
      level: 'warn',
    })
    return
  }
  setParentManagedSettings(parsedJson as Record<string, unknown>)
  resetSettingsCache()
}

export function loadSettingSourcesFromFlag(settingSourcesArg: string): void {
  try {
    const sources = parseSettingSourcesFlag(settingSourcesArg)
    setAllowedSettingSources(sources)
    resetSettingsCache()
  } catch (error) {
    if (error instanceof Error) {
      logForDebugging(
        `Invalid --setting-sources flag: ${errorMessage(error)}`,
        { level: 'error' },
      )
    }
    return cliError(`Error processing --setting-sources: ${errorMessage(error)}`)
  }
}

/**
 * Parse and load settings flags early, before init()
 * This ensures settings are filtered from the start of initialization
 */
export function eagerLoadSettings(): void {
  const startedAt = performance.now()
  profileCheckpoint('eagerLoadSettings_start')
  // Parse --settings flag early to ensure settings are loaded before init()
  const settingsFile = eagerParseCliFlag('--settings')
  if (settingsFile) {
    loadSettingsFromFlag(settingsFile)
  }

  const managedSettingsArg = eagerParseCliFlag('--managed-settings')
  if (managedSettingsArg) {
    loadManagedSettingsFromFlag(managedSettingsArg)
  }

  // Parse --setting-sources flag early to control which sources are loaded
  const settingSourcesArg = eagerParseCliFlag('--setting-sources')
  if (settingSourcesArg !== undefined) {
    loadSettingSourcesFromFlag(settingSourcesArg)
  }
  profileCheckpoint('eagerLoadSettings_end')
  recordRemoteStartupPhase('settings_load_ms', performance.now() - startedAt)
}
