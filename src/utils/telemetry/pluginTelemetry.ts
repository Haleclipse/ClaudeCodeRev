/**
 * Plugin telemetry helpers — shared field builders for plugin lifecycle events.
 *
 * Implements the twin-column privacy pattern: every user-defined-name field
 * emits both a raw value (routed to PII-tagged _PROTO_* BQ columns) and a
 * redacted twin (real name iff marketplace ∈ allowlist, else 'third-party').
 *
 * plugin_id_hash provides an opaque per-plugin aggregation key with no privacy
 * dependency — sha256(name@marketplace + FIXED_SALT) truncated to 16 chars.
 * This answers distinct-count and per-plugin-trend questions that the
 * redacted column can't, without exposing user-defined names.
 */

import { createHash } from 'crypto'
import { sep } from 'path'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
  logEvent,
} from '../../services/analytics/index.js'
import { isToolDetailsLoggingEnabled } from '../../services/analytics/metadata.js'
import type { Command } from '../../types/command.js'
import type {
  LoadedPlugin,
  PluginError,
  PluginManifest,
} from '../../types/plugin.js'
import { uniq } from '../array.js'
import { logError } from '../log.js'
import {
  registerAttributablePlugin,
  THIRD_PARTY_NAME,
} from '../messageAttribution.js'
import {
  isOfficialMarketplaceName,
  parsePluginIdentifier,
} from '../plugins/pluginIdentifier.js'
import { logOTelEvent } from './events.js'

// builtinPlugins.ts:BUILTIN_MARKETPLACE_NAME — inlined to avoid the cycle
// through commands.js. Marketplace schemas.ts enforces 'builtin' is reserved.
const BUILTIN_MARKETPLACE_NAME = 'builtin'

// Fixed salt for plugin_id_hash. Same constant across all repos and emission
// sites. Not per-org, not rotated — per-org salt would defeat cross-org
// distinct-count, rotation would break trend lines. Customers can compute the
// same hash on their known plugin names to reverse-match their own telemetry.
const PLUGIN_ID_HASH_SALT = 'claude-plugin-telemetry-v1'

/**
 * Opaque per-plugin aggregation key. Input is the name@marketplace string as
 * it appears in enabledPlugins keys, lowercased on the marketplace suffix for
 * reproducibility. 16-char truncation keeps BQ GROUP BY cardinality manageable
 * while making collisions negligible at projected 10k-plugin scale. Name case
 * is preserved in both branches (enabledPlugins keys are case-sensitive).
 */
export function hashPluginId(name: string, marketplace?: string): string {
  const key = marketplace ? `${name}@${marketplace.toLowerCase()}` : name
  return createHash('sha256')
    .update(key + PLUGIN_ID_HASH_SALT)
    .digest('hex')
    .slice(0, 16)
}

/**
 * 4-value scope enum for plugin origin. Distinct from PluginScope
 * (managed/user/project/local) which is installation-target — this is
 * marketplace-origin.
 *
 * - official: from an allowlisted Anthropic marketplace
 * - default-bundle: ships with product (@builtin), auto-enabled
 * - org: enterprise admin-pushed via managed settings (policySettings)
 * - user-local: user added marketplace or local plugin
 */
export type TelemetryPluginScope =
  | 'official'
  | 'org'
  | 'user-local'
  | 'default-bundle'

export function getTelemetryPluginScope(
  name: string,
  marketplace: string | undefined,
  managedNames: Set<string> | null,
): TelemetryPluginScope {
  if (marketplace === BUILTIN_MARKETPLACE_NAME) return 'default-bundle'
  if (isOfficialMarketplaceName(marketplace)) return 'official'
  if (managedNames?.has(name)) return 'org'
  return 'user-local'
}

// Both official marketplaces and builtin plugins are Anthropic-controlled
// — safe to expose real names in the redacted columns.
export function isAnthropicControlledScope(
  scope: TelemetryPluginScope,
): boolean {
  return scope === 'official' || scope === 'default-bundle'
}

/**
 * OTel skill_activated event, shared by the Skill tool (inline and forked
 * invocations) and slash command processing. Names of custom skills and
 * third-party plugins are only sent with OTEL_LOG_TOOL_DETAILS.
 */
export function logSkillActivated(
  skillName: string,
  command: Command | undefined,
  invocationTrigger: InvocationTrigger,
): void {
  const source = command?.type === 'prompt' ? command.source : undefined
  const pluginInfo = command?.type === 'prompt' ? command.pluginInfo : undefined
  const marketplace = pluginInfo
    ? parsePluginIdentifier(pluginInfo.repository).marketplace
    : undefined
  const isOfficial =
    source === 'builtin' ||
    source === 'bundled' ||
    (source === 'plugin' && isOfficialMarketplaceName(marketplace))
  const canLogNames = isOfficial || isToolDetailsLoggingEnabled()
  void logOTelEvent('skill_activated', {
    'skill.name': canLogNames ? skillName : 'custom_skill',
    invocation_trigger: invocationTrigger,
    ...(source && { 'skill.source': source }),
    ...(command?.kind && { 'skill.kind': command.kind }),
    ...(canLogNames &&
      pluginInfo && { 'plugin.name': pluginInfo.pluginManifest.name }),
    ...(canLogNames && marketplace && { 'marketplace.name': marketplace }),
  })
}

/**
 * skill_source / skill_loaded_from / skill_kind / skill_created_by telemetry
 * fields, each only when its value is set. Shared by tengu_skill_loaded,
 * tengu_input_command, tengu_slash_command_forked and
 * tengu_skill_tool_invocation.
 */
export function buildSkillTelemetryFields(
  source: string | undefined,
  loadedFrom: string | undefined,
  kind: string | undefined,
  createdBy: string | undefined,
): {
  skill_source?: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  skill_loaded_from?: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  skill_kind?: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  skill_created_by?: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
} {
  return {
    ...(source && {
      skill_source:
        source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
    ...(loadedFrom && {
      skill_loaded_from:
        loadedFrom as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
    ...(kind && {
      skill_kind:
        kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
    ...(createdBy && {
      skill_created_by:
        createdBy as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
  }
}

/**
 * How a plugin arrived in the session. Splits self-selected from org-pushed
 * — plugin_scope alone doesn't (an official plugin can be user-installed OR
 * org-pushed; both are scope='official').
 */
export type EnabledVia =
  | 'user-install'
  | 'org-policy'
  | 'default-enable'
  | 'seed-mount'

/** How a skill/command invocation was triggered. */
export type InvocationTrigger =
  | 'user-slash'
  | 'claude-proactive'
  | 'nested-skill'

/** Where a skill invocation executes. */
export type SkillExecutionContext = 'fork' | 'inline' | 'remote'

/** How a plugin install was initiated. */
export type InstallSource =
  | 'cli-explicit'
  | 'ui-discover'
  | 'ui-suggestion'
  | 'deep-link'

export function getEnabledVia(
  plugin: LoadedPlugin,
  managedNames: Set<string> | null,
  seedDirs: string[],
): EnabledVia {
  if (plugin.isBuiltin) return 'default-enable'
  if (managedNames?.has(plugin.name)) return 'org-policy'
  // Trailing sep: /opt/plugins must not match /opt/plugins-extra
  if (
    seedDirs.some(dir =>
      plugin.path.startsWith(dir.endsWith(sep) ? dir : dir + sep),
    )
  ) {
    return 'seed-mount'
  }
  return 'user-install'
}

/**
 * Common plugin telemetry fields keyed off name@marketplace. Returns the
 * hash, scope enum, and the redacted-twin columns. The raw _PROTO_* fields
 * (which require the PII-tagged marker type) are added by
 * buildPluginAttributionFields.
 */
export function buildPluginTelemetryFields(
  name: string,
  marketplace: string | undefined,
  managedNames: Set<string> | null = null,
): {
  plugin_id_hash: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  plugin_scope: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  plugin_name_redacted: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  marketplace_name_redacted: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  is_official_plugin: boolean
} {
  const scope = getTelemetryPluginScope(name, marketplace, managedNames)
  const isAnthropicControlled = isAnthropicControlledScope(scope)
  return {
    plugin_id_hash: hashPluginId(
      name,
      marketplace,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    plugin_scope:
      scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    plugin_name_redacted: (isAnthropicControlled
      ? name
      : THIRD_PARTY_NAME) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    marketplace_name_redacted: (isAnthropicControlled && marketplace
      ? marketplace
      : THIRD_PARTY_NAME) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    is_official_plugin: isAnthropicControlled,
  }
}

/**
 * The raw _PROTO_* name columns together with buildPluginTelemetryFields.
 */
export function buildPluginAttributionFields(
  name: string,
  marketplace: string | undefined,
  managedNames: Set<string> | null = null,
): ReturnType<typeof buildPluginTelemetryFields> & {
  _PROTO_plugin_name: AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED
  _PROTO_marketplace_name?: AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED
} {
  return {
    _PROTO_plugin_name:
      name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    ...(marketplace && {
      _PROTO_marketplace_name:
        marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
    }),
    ...buildPluginTelemetryFields(name, marketplace, managedNames),
  }
}

/**
 * tengu_plugin_folder_shadowed, for a component that the plugin manifest
 * declares while its default folder also exists.
 */
export function logPluginFolderShadowed(
  name: string,
  marketplace: string | undefined,
  component: string,
): void {
  logEvent('tengu_plugin_folder_shadowed', {
    component:
      component as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...buildPluginAttributionFields(name, marketplace),
  })
}

/**
 * tengu_plugin_name_collision, once per name that two or more different
 * sources provide. With `resolves`, the source of the last item is reported
 * as the winner.
 */
export function logPluginNameCollisions(
  itemType: 'agent' | 'command' | 'outputStyle' | 'skill',
  items: ReadonlyArray<{ name: string; source: string }>,
  options: { resolves: boolean },
): void {
  const sourcesByName = new Map<string, string[]>()
  for (const { name, source } of items) {
    const sources = sourcesByName.get(name)
    if (sources === undefined) sourcesByName.set(name, [source])
    else sources.push(source)
  }
  for (const [name, sources] of sourcesByName) {
    const uniqueSources = uniq(sources)
    if (uniqueSources.length < 2) continue
    logEvent('tengu_plugin_name_collision', {
      item_type:
        itemType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      _PROTO_skill_name:
        name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
      item_name_hash: hashPluginId(
        name,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      source_count: uniqueSources.length,
      sources: uniqueSources
        .sort()
        .join(',') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(options.resolves && {
        winner_source: sources.at(
          -1,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
    })
  }
}

/** buildPluginAttributionFields for a plugin id (name@marketplace). */
export function buildPluginIdAttributionFields(
  pluginId: string,
  managedNames: Set<string> | null = null,
): ReturnType<typeof buildPluginAttributionFields> {
  const { name, marketplace } = parsePluginIdentifier(pluginId)
  return buildPluginAttributionFields(name, marketplace, managedNames)
}

/**
 * Per-invocation callers (SkillTool, processSlashCommand) pass
 * managedNames=null — the session-level tengu_plugin_enabled_for_session
 * event carries the authoritative plugin_scope, and per-invocation rows can
 * join on plugin_id_hash to recover it. This keeps hot-path call sites free
 * of the extra settings read.
 */
export function buildPluginCommandTelemetryFields(
  pluginInfo: { pluginManifest: PluginManifest; repository: string },
  managedNames: Set<string> | null = null,
): ReturnType<typeof buildPluginAttributionFields> {
  const { marketplace } = parsePluginIdentifier(pluginInfo.repository)
  return buildPluginAttributionFields(
    pluginInfo.pluginManifest.name,
    marketplace,
    managedNames,
  )
}

/**
 * Record the enabled plugins from official marketplaces and the built-in ones
 * as plugins whose names API event attribution may report.
 */
export function registerOfficialPluginsForAttribution(
  plugins: LoadedPlugin[],
  managedNames: Set<string> | null,
): void {
  for (const plugin of plugins) {
    try {
      const { marketplace } = parsePluginIdentifier(plugin.repository)
      if (
        isAnthropicControlledScope(
          getTelemetryPluginScope(plugin.name, marketplace, managedNames),
        )
      ) {
        registerAttributablePlugin(plugin.name, marketplace)
      }
    } catch (error) {
      logError(error)
    }
  }
}

/**
 * Emit tengu_plugin_enabled_for_session once per enabled plugin at session
 * start. Supplements tengu_skill_loaded (which still fires per-skill) — use
 * this for plugin-level aggregates instead of DISTINCT-on-prefix hacks.
 * A plugin with 5 skills emits 5 skill_loaded rows but 1 of these.
 */
export function logPluginsEnabledForSession(
  plugins: LoadedPlugin[],
  managedNames: Set<string> | null,
  seedDirs: string[],
): void {
  const logDetails = isToolDetailsLoggingEnabled()
  for (const plugin of plugins) {
    const { marketplace } = parsePluginIdentifier(plugin.repository)
    const scope = getTelemetryPluginScope(plugin.name, marketplace, managedNames)
    const enabledVia = getEnabledVia(plugin, managedNames, seedDirs)
    const skillPathCount =
      (plugin.skillsPath ? 1 : 0) + (plugin.skillsPaths?.length ?? 0)
    const commandPathCount =
      (plugin.commandsPath ? 1 : 0) + (plugin.commandsPaths?.length ?? 0)
    const agentPathCount =
      (plugin.agentsPath ? 1 : 0) + (plugin.agentsPaths?.length ?? 0)

    // OTel event; names as in the other plugin events
    const reportNames = isAnthropicControlledScope(scope) || logDetails
    void logOTelEvent('plugin_loaded', {
      'plugin.name': reportNames ? plugin.name : THIRD_PARTY_NAME,
      ...(marketplace && {
        'marketplace.name': reportNames ? marketplace : THIRD_PARTY_NAME,
      }),
      ...(reportNames &&
        plugin.manifest.version && {
          'plugin.version': plugin.manifest.version,
        }),
      'plugin.scope': scope,
      enabled_via: enabledVia,
      plugin_id_hash: hashPluginId(plugin.name, marketplace),
      has_hooks: plugin.hooksConfig !== undefined,
      has_mcp: plugin.mcpServers !== undefined,
      skill_path_count: skillPathCount,
      command_path_count: commandPathCount,
      agent_path_count: agentPathCount,
    })

    logEvent('tengu_plugin_enabled_for_session', {
      ...buildPluginAttributionFields(plugin.name, marketplace, managedNames),
      enabled_via:
        enabledVia as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      skill_path_count: skillPathCount,
      command_path_count: commandPathCount,
      agent_path_count: agentPathCount,
      has_mcp: plugin.mcpServers !== undefined,
      has_lsp: plugin.lspServers !== undefined,
      has_hooks: plugin.hooksConfig !== undefined,
      has_settings: plugin.settings !== undefined,
      ...(plugin.settings && {
        settings_keys: Object.keys(plugin.settings)
          .sort()
          .join(
            ',',
          ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(plugin.manifest.version && {
        version: plugin.manifest
          .version as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
    })
  }
}

/**
 * Bounded-cardinality error bucket for CLI plugin operation failures.
 * Maps free-form error messages to 5 stable categories so dashboard
 * GROUP BY stays tractable.
 */
export type PluginCommandErrorCategory =
  | 'network'
  | 'not-found'
  | 'permission'
  | 'validation'
  | 'unknown'

export function classifyPluginCommandError(
  error: unknown,
): PluginCommandErrorCategory {
  const msg = String((error as { message?: unknown })?.message ?? error)
  if (
    /ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|ECONNRESET|network|Could not resolve|Connection refused|timed out/i.test(
      msg,
    )
  ) {
    return 'network'
  }
  if (/\b404\b|not found|does not exist|no such plugin/i.test(msg)) {
    return 'not-found'
  }
  if (/\b40[13]\b|EACCES|EPERM|permission denied|unauthorized/i.test(msg)) {
    return 'permission'
  }
  if (/invalid|malformed|schema|validation|parse error/i.test(msg)) {
    return 'validation'
  }
  return 'unknown'
}

/**
 * Emit tengu_plugin_load_failed once per error surfaced by session-start
 * plugin loading. Pairs with tengu_plugin_enabled_for_session so dashboards
 * can compute a load-success rate. PluginError.type is already a bounded
 * enum — use it directly as error_category.
 */
export function logPluginLoadErrors(
  errors: PluginError[],
  managedNames: Set<string> | null,
): void {
  for (const err of errors) {
    const { name, marketplace } = parsePluginIdentifier(err.source)
    // Not all PluginError variants carry a plugin name (some have pluginId,
    // some are marketplace-level). Use the 'plugin' property if present,
    // fall back to the name parsed from err.source.
    const pluginName = 'plugin' in err && err.plugin ? err.plugin : name
    logEvent('tengu_plugin_load_failed', {
      error_category:
        err.type as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...('component' in err && {
        component:
          err.component as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...('errno' in err &&
        err.errno && {
          errno:
            err.errno as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
      ...buildPluginAttributionFields(pluginName, marketplace, managedNames),
    })
  }
}
