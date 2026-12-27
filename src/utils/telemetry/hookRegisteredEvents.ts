/**
 * OTel hook_registered events: one per configured hook, sent at startup.
 */

import { resolve } from 'path'
import { isToolDetailsLoggingEnabled } from '../../services/analytics/metadata.js'
import type { LoadedPlugin } from '../../types/plugin.js'
import {
  shouldAllowManagedHooksOnly,
  shouldDisableAllHooksIncludingManaged,
} from '../hooks/hooksConfigSnapshot.js'
import { THIRD_PARTY_NAME } from '../messageAttribution.js'
import { parsePluginIdentifier } from '../plugins/pluginIdentifier.js'
import { SETTING_SOURCES } from '../settings/constants.js'
import {
  getSettingsFilePathForSource,
  getSettingsForSource,
} from '../settings/settings.js'
import { logOTelEvent } from './events.js'
import {
  getTelemetryPluginScope,
  hashPluginId,
  isAnthropicControlledScope,
} from './pluginTelemetry.js'

/**
 * Sends nothing when all hooks are disabled. With managed hooks only, sends the
 * policy settings' hooks and those of the managed plugins.
 */
export function logRegisteredHooks(
  plugins: LoadedPlugin[],
  managedNames: Set<string> | null,
): void {
  if (shouldDisableAllHooksIncludingManaged()) return
  const logDetails = isToolDetailsLoggingEnabled()
  const managedOnly = shouldAllowManagedHooksOnly()
  // Two sources that resolve to one settings file count once
  const seenFiles = new Set<string>()
  for (const source of SETTING_SOURCES) {
    if (managedOnly && source !== 'policySettings') continue
    const filePath = getSettingsFilePathForSource(source)
    if (filePath) {
      const resolved = resolve(filePath)
      if (seenFiles.has(resolved)) continue
      seenFiles.add(resolved)
    }
    const hooks = getSettingsForSource(source)?.hooks
    if (!hooks) continue
    for (const [event, matchers] of Object.entries(hooks)) {
      for (const matcher of matchers) {
        for (const hook of matcher.hooks) {
          void logOTelEvent('hook_registered', {
            hook_event: event,
            hook_type: hook.type,
            hook_source: source,
            ...(logDetails &&
              matcher.matcher && { hook_matcher: matcher.matcher }),
          })
        }
      }
    }
  }
  for (const plugin of plugins) {
    if (!plugin.hooksConfig) continue
    if (managedOnly && !managedNames?.has(plugin.name)) continue
    const { marketplace } = parsePluginIdentifier(plugin.repository)
    const reportName =
      isAnthropicControlledScope(
        getTelemetryPluginScope(plugin.name, marketplace, managedNames),
      ) || logDetails
    for (const [event, matchers] of Object.entries(plugin.hooksConfig)) {
      for (const matcher of matchers) {
        for (const hook of matcher.hooks) {
          void logOTelEvent('hook_registered', {
            hook_event: event,
            hook_type: hook.type,
            hook_source: 'pluginHook',
            'plugin.name': reportName ? plugin.name : THIRD_PARTY_NAME,
            plugin_id_hash: hashPluginId(plugin.name, marketplace),
            ...(logDetails &&
              matcher.matcher && { hook_matcher: matcher.matcher }),
          })
        }
      }
    }
  }
}
