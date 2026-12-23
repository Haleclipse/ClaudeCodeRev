import { feature } from 'bun:bundle'
import type { z } from 'zod/v4'
import { getIsRemoteMode } from '../../bootstrap/state.js'
import type { SDKControlReloadPluginsResponseSchema } from '../../entrypoints/sdk/controlSchemas.js'
import { getRemoteSessionHandle } from '../../remote/remoteSessionHandle.js'
import { redownloadUserSettings } from '../../services/settingsSync/index.js'
import type { LocalCommandCall } from '../../types/command.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { formatDependencyCountSuffix } from '../../utils/plugins/dependencyResolver.js'
import { resolveMissingDependencies } from '../../utils/plugins/missingDependencies.js'
import { refreshActivePlugins } from '../../utils/plugins/refresh.js'
import { settingsChangeDetector } from '../../utils/settings/changeDetector.js'
import { plural } from '../../utils/stringUtils.js'

type ReloadPluginsResponse = z.infer<
  ReturnType<typeof SDKControlReloadPluginsResponseSchema>
>

export const call: LocalCommandCall = async (_args, context) => {
  // Attached cloud session: reload the plugins of the remote process
  const remote = getRemoteSessionHandle()
  if (remote?.kind === 'ccr') {
    const response = (await remote.sendControlRequest({
      subtype: 'reload_plugins',
    })) as ReloadPluginsResponse
    const parts = [
      n(response.plugins.length, 'plugin'),
      n(response.commands.length, 'skill'),
      n(response.agents.length, 'agent'),
      n(response.mcpServers.length, 'plugin MCP server'),
    ]
    let remoteMsg = `Reloaded on remote: ${parts.join(' · ')}`
    if (response.error_count > 0) {
      remoteMsg += `\n${n(response.error_count, 'error')} during load. Run /doctor on the remote for details.`
    }
    return { type: 'text', value: remoteMsg }
  }

  // CCR: re-pull user settings before the cache sweep so enabledPlugins /
  // extraKnownMarketplaces pushed from the user's local CLI (settingsSync)
  // take effect. Non-CCR headless (e.g. vscode SDK subprocess) shares disk
  // with whoever writes settings — the file watcher delivers changes, no
  // re-pull needed there.
  //
  // Managed settings intentionally NOT re-fetched: it already polls hourly
  // (POLLING_INTERVAL_MS), and policy enforcement is eventually-consistent
  // by design (stale-cache fallback on fetch failure). Interactive
  // /reload-plugins has never re-fetched it either.
  //
  // No retries: user-initiated command, one attempt + fail-open. The user
  // can re-run /reload-plugins to retry. Startup path keeps its retries.
  if (
    feature('DOWNLOAD_USER_SETTINGS') &&
    (isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) || getIsRemoteMode())
  ) {
    const applied = await redownloadUserSettings()
    // applyRemoteEntriesToLocal uses markInternalWrite to suppress the
    // file watcher (correct for startup, nothing listening yet); fire
    // notifyChange here so mid-session applySettingsChange runs.
    if (applied) {
      settingsChangeDetector.notifyChange('userSettings')
    }
  }

  let r = await refreshActivePlugins(context.setAppState)

  // Install dependencies that are missing from added marketplaces, then
  // refresh again so they take part in this reload.
  let dependencySuffix = ''
  const resolved = await resolveMissingDependencies(r.errors)
  if (resolved.installed.length > 0) {
    dependencySuffix = `${formatDependencyCountSuffix(resolved.installed)} resolved`
    r = await refreshActivePlugins(context.setAppState)
  }

  const parts = [
    n(r.enabled_count, 'plugin'),
    n(r.command_count, 'skill'),
    n(r.agent_count, 'agent'),
    n(r.hook_count, 'hook'),
    // "plugin MCP/LSP" disambiguates from user-config/built-in servers,
    // which /reload-plugins doesn't touch. Commands/hooks are plugin-only;
    // agent_count is total agents (incl. built-ins). (gh-31321)
    n(r.mcp_count, 'plugin MCP server'),
    n(r.lsp_count, 'plugin LSP server'),
  ]
  let msg = `Reloaded: ${parts.join(' · ')}${dependencySuffix}`

  if (r.error_count > 0) {
    msg += `\n${n(r.error_count, 'error')} during load. Run /doctor for details.`
  }

  return { type: 'text', value: msg }
}

function n(count: number, noun: string): string {
  return `${count} ${plural(count, noun)}`
}
