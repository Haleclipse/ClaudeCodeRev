/**
 * resolveSettings and filterEscalatingDefaultMode of the Agent SDK: the
 * settings cascade for a given cwd and source list, read in this process.
 */

import type {
  ProvenanceEntry,
  ResolvedSettings,
  ResolvedSettingSource,
  ResolveSettingsOptions,
  Settings,
} from '@anthropic-ai/claude-agent-sdk'
import { resolve } from 'path'
import {
  getAllowedSettingSources,
  getFlagSettingsInline,
  getFlagSettingsPath,
  getOriginalCwd,
  getParentManagedSettings,
  setAllowedSettingSources,
  setFlagSettingsInline,
  setFlagSettingsPath,
  setOriginalCwd,
  setParentManagedSettings,
} from '../../bootstrap/state.js'
import { getFsImplementation } from '../../utils/fsOperations.js'
import type { SettingSource } from '../../utils/settings/constants.js'
import {
  ensureMdmSettingsLoaded,
  getHkcuSettings,
  getMdmSettings,
  getWslInheritsWindowsSettings,
} from '../../utils/settings/mdm/settings.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import {
  getEffectiveSettingSource,
  getPolicySettingsOrigin,
  getSettingsFilePathForSource,
  getSettingsWithSources,
  type SettingsDeps,
} from '../../utils/settings/settingsCascade.js'
import type { SettingsJson } from '../../utils/settings/types.js'

const SOURCE_BY_NAME = {
  user: 'userSettings',
  project: 'projectSettings',
  local: 'localSettings',
} as const satisfies Record<string, SettingSource>

const NAME_BY_SOURCE: Record<SettingSource, ResolvedSettingSource> = {
  userSettings: 'user',
  projectSettings: 'project',
  localSettings: 'local',
  flagSettings: 'flag',
  policySettings: 'managed',
}

const DEFAULT_SOURCES = ['user', 'project', 'local'] as const

const ESCALATING_MODES: ReadonlySet<string> = new Set([
  'bypassPermissions',
  'auto',
  'acceptEdits',
])

// Tiers committed to the repository
const REPO_SOURCES: ReadonlySet<ResolvedSettingSource> = new Set([
  'project',
] as const)

/**
 * The effective settings without an escalating permissions.defaultMode that
 * comes from a repository-committed tier.
 */
export function filterEscalatingDefaultMode(
  resolved: ResolvedSettings,
): Settings {
  const mode = resolved.effective.permissions?.defaultMode
  if (!mode || !ESCALATING_MODES.has(mode)) return resolved.effective
  for (let i = resolved.sources.length - 1; i >= 0; i--) {
    const entry = resolved.sources[i]!
    if (entry.settings.permissions?.defaultMode !== undefined) {
      if (REPO_SOURCES.has(entry.source)) {
        const { defaultMode: _, ...permissions } =
          resolved.effective.permissions ?? {}
        return { ...resolved.effective, permissions }
      }
      return resolved.effective
    }
  }
  return resolved.effective
}

/**
 * Loads the settings the CLI would see for `options`, without running the
 * policyHelper. The global state it sets for the read is restored afterwards.
 */
export async function resolveSettings(
  options: ResolveSettingsOptions = {},
): Promise<ResolvedSettings> {
  await ensureMdmSettingsLoaded()
  const originalCwd = getOriginalCwd()
  const allowedSettingSources = getAllowedSettingSources()
  const parentManagedSettings = getParentManagedSettings()
  const flagSettingsInline = getFlagSettingsInline()
  const flagSettingsPath = getFlagSettingsPath()
  try {
    setOriginalCwd(resolve(options.cwd ?? getFsImplementation().cwd()))
    setAllowedSettingSources(
      (options.settingSources ?? DEFAULT_SOURCES).map(
        name => SOURCE_BY_NAME[name],
      ),
    )
    setParentManagedSettings(
      (options.managedSettings as Record<string, unknown>) ?? null,
    )
    setFlagSettingsInline(null)
    setFlagSettingsPath(undefined)

    const deps: SettingsDeps = {
      mdm: getMdmSettings,
      hkcu: getHkcuSettings,
      wslInherits: getWslInheritsWindowsSettings,
      ...(options.serverManagedSettings !== undefined && {
        remote: () => options.serverManagedSettings as SettingsJson,
      }),
    }
    const { effective, sources } = getSettingsWithSources(deps)
    const policyOrigin = getPolicySettingsOrigin(deps) ?? undefined
    const resolvedSources = sources.map(({ source, settings }) => ({
      source: NAME_BY_SOURCE[source],
      settings: settings as Settings,
      path:
        source === 'policySettings'
          ? undefined
          : getSettingsFilePathForSource(source),
      ...(source === 'policySettings' && { policyOrigin }),
    }))
    const provenance: Record<string, ProvenanceEntry> = {}
    for (const key of Object.keys(effective)) {
      const source = getEffectiveSettingSource(key as keyof SettingsJson, deps)
      if (source) {
        provenance[key] = {
          source: NAME_BY_SOURCE[source],
          path:
            source === 'policySettings'
              ? undefined
              : getSettingsFilePathForSource(source),
          ...(source === 'policySettings' && { policyOrigin }),
        }
      }
    }
    return {
      effective: effective as Settings,
      provenance,
      sources: resolvedSources,
    }
  } finally {
    setOriginalCwd(originalCwd)
    setAllowedSettingSources(allowedSettingSources)
    setParentManagedSettings(parentManagedSettings)
    setFlagSettingsInline(flagSettingsInline)
    setFlagSettingsPath(flagSettingsPath)
    resetSettingsCache()
  }
}
