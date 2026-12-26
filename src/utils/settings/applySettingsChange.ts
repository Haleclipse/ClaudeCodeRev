import { resolve } from 'path'
import { clearCommandMemoizationCaches } from '../../commands.js'
// Side-effect import; no visible usage.
import '../../services/analytics/growthbook.js'
import { isAwaySummaryEnabled } from '../../services/awaySummary.js'
import type { AppState } from '../../state/AppStateStore.js'
import type { ToolPermissionContext } from '../../Tool.js'
import { saveGlobalConfig } from '../config.js'
import { logForDebugging } from '../debug.js'
// Side-effect imports; no visible usage.
import '../envDynamic.js'
import '../envUtils.js'
import { updateHooksConfigSnapshot } from '../hooks/hooksConfigSnapshot.js'
import { expandPath } from '../path.js'
import { applyPermissionUpdate } from '../permissions/PermissionUpdate.js'
import {
  createDisabledBypassPermissionsContext,
  findOverlyBroadBashPermissions,
  isBypassPermissionsModeDisabled,
  removeDangerousPermissions,
  transitionPlanAutoMode,
} from '../permissions/permissionSetup.js'
import { syncPermissionRulesFromDisk } from '../permissions/permissions.js'
import { loadAllPermissionRulesFromDisk } from '../permissions/permissionsLoader.js'
import { getMappedDriveRoots } from '../permissions/trustedNetworkDirectories.js'
import { EDITABLE_SETTING_SOURCES, type SettingSource } from './constants.js'
import { getInitialSettings, getSettingsForSource } from './settings.js'

/**
 * Apply a settings change to app state. Re-reads settings from disk,
 * reloads permissions and hooks, and pushes the new state.
 *
 * Used by both the interactive path (AppState.tsx via useSettingsChange) and
 * the headless/SDK path (print.ts direct subscribe) so that managed-settings
 * / policy changes are fully applied in both modes.
 *
 * The settings cache is reset by the notifier (changeDetector.fanOut) before
 * listeners are iterated, so getInitialSettings() here reads fresh disk
 * state. Previously this function reset the cache itself, which — combined
 * with useSettingsChange's own reset — caused N disk reloads per notification
 * for N subscribers.
 *
 * Side-effects like clearing auth caches and applying env vars are handled by
 * `onChangeAppState` which fires when `settings` changes in state.
 */
export function applySettingsChange(
  source: SettingSource,
  setAppState: (f: (prev: AppState) => AppState) => void,
): void {
  const newSettings = getInitialSettings()

  logForDebugging(`Settings changed from ${source}, updating app state`)

  const updatedRules = loadAllPermissionRulesFromDisk()
  updateHooksConfigSnapshot()
  clearCommandMemoizationCaches()

  setAppState(prev => {
    let newContext = syncPermissionRulesFromDisk(
      prev.toolPermissionContext,
      updatedRules,
    )

    // Ant-only: re-strip overly broad Bash allow rules after settings sync
    if (
      process.env.USER_TYPE === 'ant' &&
      process.env.CLAUDE_CODE_ENTRYPOINT !== 'local-agent'
    ) {
      const overlyBroad = findOverlyBroadBashPermissions(updatedRules, [])
      if (overlyBroad.length > 0) {
        newContext = removeDangerousPermissions(newContext, overlyBroad)
      }
    }

    newContext = syncAdditionalDirectoriesFromSettings(
      newContext,
      prev.settings.permissions?.additionalDirectories,
      newSettings.permissions?.additionalDirectories,
      source,
    )

    if (
      newContext.isBypassPermissionsModeAvailable &&
      isBypassPermissionsModeDisabled()
    ) {
      newContext = createDisabledBypassPermissionsContext(newContext)
    }

    // Drop the stash for setting sources: their rules were just reloaded
    // from disk, and auto mode re-strips them (transitionPlanAutoMode)
    if (newContext.strippedDangerousRules !== undefined) {
      const settingSources = new Set<string>(EDITABLE_SETTING_SOURCES)
      const kept: NonNullable<ToolPermissionContext['strippedDangerousRules']> =
        {}
      for (const [source, rules] of Object.entries(
        newContext.strippedDangerousRules,
      )) {
        if (rules && !settingSources.has(source)) {
          kept[source as keyof typeof kept] = [...rules]
        }
      }
      newContext = { ...newContext, strippedDangerousRules: kept }
    }

    newContext = transitionPlanAutoMode(newContext)

    // Sync effortLevel from settings to top-level AppState when it changes
    // (e.g. via applyFlagSettings from IDE). Only propagate if the setting
    // itself changed — otherwise unrelated settings churn (e.g. tips dismissal
    // on startup) would clobber a --effort CLI flag value held in AppState.
    const prevEffort = prev.settings.effortLevel
    const newEffort = newSettings.effortLevel
    const effortChanged = prevEffort !== newEffort
    const awaySummaryEnabled = isAwaySummaryEnabled()
    if (effortChanged) {
      saveGlobalConfig(current =>
        current.unpinOpus47LaunchEffort
          ? current
          : { ...current, unpinOpus47LaunchEffort: true },
      )
    }

    return {
      ...prev,
      settings: newSettings,
      toolPermissionContext: newContext,
      // Only propagate a defined new value — when the disk key is absent
      // (e.g. /effort max for non-ants writes undefined; --effort CLI flag),
      // prev.settings.effortLevel can be stale, so effortChanged would be
      // true and we'd wipe a session-scoped value held in effortValue.
      ...(effortChanged && newEffort !== undefined && { effortValue: newEffort }),
      ...(prev.awaySummaryEnabled !== awaySummaryEnabled && {
        awaySummaryEnabled,
      }),
    }
  })
}

/**
 * Apply additionalDirectories added to / removed from settings to the
 * permission context (destination localSettings). Directories that came from
 * --add-dir, a command or the session are left alone. A flag-settings change
 * also updates the trusted mapped network drives.
 */
function syncAdditionalDirectoriesFromSettings(
  context: ToolPermissionContext,
  prevDirectories: string[] | undefined,
  nextDirectories: string[] | undefined,
  source: SettingSource,
): ToolPermissionContext {
  const prevSet = new Set((prevDirectories ?? []).map(normalizeDirectory))
  const nextSet = new Set((nextDirectories ?? []).map(normalizeDirectory))
  const current = context.additionalWorkingDirectories
  const removed = [...prevSet].filter(
    dir => !nextSet.has(dir) && !isNonSettingsDirectorySource(current.get(dir)?.source),
  )
  const added = [...nextSet].filter(
    dir => !prevSet.has(dir) && !isNonSettingsDirectorySource(current.get(dir)?.source),
  )
  if (
    removed.length === 0 &&
    added.length === 0 &&
    source !== 'flagSettings'
  ) {
    return context
  }
  let updated = context
  if (source === 'flagSettings') {
    const flagDirectories = new Set(
      (
        getSettingsForSource('flagSettings')?.permissions
          ?.additionalDirectories ?? []
      ).map(normalizeDirectory),
    )
    const trusted = new Map(updated.trustedNetworkDirectories ?? [])
    let trustedChanged = false
    // Drives no longer in the flag settings go with their shares, unless
    // --add-dir brought them in
    for (const dir of [...trusted.keys()]) {
      if (!flagDirectories.has(dir) && current.get(dir)?.source !== 'cliArg') {
        for (const root of trusted.get(dir) ?? []) {
          if (root !== dir) removed.push(root)
        }
        trusted.delete(dir)
        trustedChanged = true
      }
    }
    for (const dir of flagDirectories) {
      if (!trusted.has(dir)) {
        const roots = getMappedDriveRoots(dir)
        if (roots.length > 0) {
          trusted.set(dir, roots)
          for (const root of roots) {
            if (root !== dir) added.push(root)
          }
          trustedChanged = true
        }
      }
    }
    if (trustedChanged) {
      updated = { ...updated, trustedNetworkDirectories: trusted }
    }
  }
  if (removed.length > 0) {
    updated = applyPermissionUpdate(updated, {
      type: 'removeDirectories',
      directories: removed,
      destination: 'localSettings',
    })
  }
  if (added.length > 0) {
    updated = applyPermissionUpdate(updated, {
      type: 'addDirectories',
      directories: added,
      destination: 'localSettings',
    })
  }
  return updated
}

function isNonSettingsDirectorySource(source: string | undefined): boolean {
  return source === 'cliArg' || source === 'command' || source === 'session'
}

function normalizeDirectory(dir: string): string {
  return resolve(expandPath(dir))
}
