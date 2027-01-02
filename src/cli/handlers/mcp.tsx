/**
 * MCP subcommand handlers — extracted from main.tsx for lazy loading.
 * These are dynamically imported only when the corresponding `claude mcp *` command runs.
 */

import { stat } from 'fs/promises'
import pMap from 'p-map'
import { cwd } from 'process'
import React, { Suspense, use } from 'react'
import { MCPServerDesktopImportDialog } from '../../components/MCPServerDesktopImportDialog.js'
import { McpParsingWarnings } from '../../components/mcp/McpParsingWarnings.js'
import type { Root } from '../../ink.js'
import { Box, render, Text } from '../../ink.js'
import { KeybindingSetup } from '../../keybindings/KeybindingProviderSetup.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import {
  clearMcpClientConfig,
  clearServerTokensFromLocalStorage,
  getMcpClientConfig,
  readClientSecret,
  saveMcpClientSecret,
} from '../../services/mcp/auth.js'
import {
  connectToServer,
  getMcpServerConnectionBatchSize,
} from '../../services/mcp/client.js'
import {
  addMcpConfig,
  getAllMcpConfigs,
  getMcpConfigByName,
  readMcpJsonServers,
  removeMcpConfig,
} from '../../services/mcp/config.js'
import type {
  ConfigScope,
  ScopedMcpServerConfig,
} from '../../services/mcp/types.js'
import {
  describeMcpConfigFilePath,
  ensureConfigScope,
  getScopeLabel,
} from '../../services/mcp/utils.js'
import { AppStateProvider } from '../../state/AppState.js'
import { uniq } from '../../utils/array.js'
import {
  getCurrentProjectConfig,
  getGlobalConfig,
  saveCurrentProjectConfig,
} from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage, isFsInaccessible } from '../../utils/errors.js'
import { gracefulShutdown } from '../../utils/gracefulShutdown.js'
import { safeParseJSON } from '../../utils/json.js'
import { getPlatform } from '../../utils/platform.js'
import { RenderOnceAndExit } from '../../utils/staticRender.js'
import { cliError, cliOk } from '../exit.js'

async function checkMcpServerHealth(
  name: string,
  server: ScopedMcpServerConfig,
): Promise<string> {
  try {
    const result = await connectToServer(name, server)
    if (result.type === 'connected') {
      return '✓ Connected'
    } else if (result.type === 'needs-auth') {
      return '! Needs authentication'
    } else {
      return '✗ Failed to connect'
    }
  } catch (_error) {
    return '✗ Connection error'
  }
}

// mcp serve (lines 4512–4532)
export async function mcpServeHandler({
  debug,
  verbose,
}: {
  debug?: boolean
  verbose?: boolean
}): Promise<void> {
  const providedCwd = cwd()
  logEvent('tengu_mcp_start', {})

  try {
    await stat(providedCwd)
  } catch (error) {
    if (isFsInaccessible(error)) {
      logFeatureBad('cli_mcp_serve', 'cli_mcp_serve_cwd_missing')
      cliError(`Error: Directory ${providedCwd} does not exist`)
    }
    throw error
  }

  try {
    const { setup } = await import('../../setup.js')
    await setup(providedCwd, 'default', false, false, undefined, false)
    const { startMCPServer } = await import('../../entrypoints/mcp.js')
    await startMCPServer(providedCwd, debug ?? false, verbose ?? false)
    logFeatureOk('cli_mcp_serve')
  } catch (error) {
    logFeatureBad('cli_mcp_serve', 'cli_mcp_serve_start_failed')
    cliError(`Error: Failed to start MCP server: ${error}`)
  }
}

// mcp remove (lines 4545–4635)
export async function mcpRemoveHandler(
  root: Root,
  name: string,
  options: { scope?: string },
): Promise<void> {
  // Look up config before removing so we can clean up secure storage
  const serverBeforeRemoval = getMcpConfigByName(name)

  const cleanupSecureStorage = async () => {
    if (
      serverBeforeRemoval &&
      (serverBeforeRemoval.type === 'sse' ||
        serverBeforeRemoval.type === 'http')
    ) {
      try {
        await clearServerTokensFromLocalStorage(name, serverBeforeRemoval)
        await clearMcpClientConfig(name, serverBeforeRemoval)
      } catch (error) {
        logForDebugging(
          `mcp remove: secure-storage cleanup for "${name}" failed: ${errorMessage(error)}`,
          { level: 'warn' },
        )
      }
    }
  }

  let removedFrom: ConfigScope
  try {
    if (options.scope) {
      const scope = ensureConfigScope(options.scope)
      logEvent('tengu_mcp_delete', {
        name: name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        scope:
          scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })

      await removeMcpConfig(name, scope)
      await cleanupSecureStorage()
      removedFrom = scope
    } else {
      // If no scope specified, check where the server exists
      const projectConfig = getCurrentProjectConfig()
      const globalConfig = getGlobalConfig()

      // Check if server exists in project scope (.mcp.json), counting entries
      // that do not validate too
      const projectServers = await readMcpJsonServers().catch(
        (): Record<string, unknown> => ({}),
      )
      const mcpJsonExists = Object.hasOwn(projectServers, name)

      // Count how many scopes contain this server
      const scopes: Array<Exclude<ConfigScope, 'dynamic'>> = []
      if (projectConfig.mcpServers?.[name]) scopes.push('local')
      if (mcpJsonExists) scopes.push('project')
      if (globalConfig.mcpServers?.[name]) scopes.push('user')

      if (scopes.length === 0) {
        const allNames = [
          ...Object.keys(projectConfig.mcpServers ?? {}),
          ...Object.keys(projectServers),
          ...Object.keys(globalConfig.mcpServers ?? {}),
        ]
        const configured = uniq(allNames).sort()
        logFeatureBad('cli_mcp_remove', 'cli_mcp_remove_not_found')
        return cliError(
          configured.length > 0
            ? `No MCP server found with name: "${name}". Configured servers: ${configured.join(', ')}`
            : `No MCP server found with name: "${name}". No MCP servers are configured.`,
        )
      } else if (scopes.length === 1) {
        // Server exists in only one scope, remove it
        const scope = scopes[0]!
        logEvent('tengu_mcp_delete', {
          name: name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          scope:
            scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })

        await removeMcpConfig(name, scope)
        await cleanupSecureStorage()
        removedFrom = scope
      } else {
        // Server exists in multiple scopes
        process.stderr.write(
          `MCP server "${name}" exists in multiple scopes:\n`,
        )
        scopes.forEach(scope => {
          process.stderr.write(
            `  - ${getScopeLabel(scope)} (${describeMcpConfigFilePath(scope)})\n`,
          )
        })
        process.stderr.write('\nTo remove from a specific scope, use:\n')
        scopes.forEach(scope => {
          process.stderr.write(`  claude mcp remove "${name}" -s ${scope}\n`)
        })
        logFeatureBad('cli_mcp_remove', 'cli_mcp_remove_ambiguous_scope')
        return cliError()
      }
    }
  } catch (error) {
    logFeatureBad('cli_mcp_remove', 'cli_mcp_remove_failed')
    return cliError(errorMessage(error))
  }
  logFeatureOk('cli_mcp_remove')

  const displayName = options.scope ? name : `"${name}"`
  root.render(
    <RenderOnceAndExit>
      <Box flexDirection="column">
        <Text>
          Removed MCP server {displayName} from {removedFrom} config
        </Text>
        <Text>File modified: {describeMcpConfigFilePath(removedFrom)}</Text>
      </Box>
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
}

type McpServerHealth = {
  name: string
  server: ScopedMcpServerConfig
  status: string
}

// Intentionally excluding sse-ide servers here since they're internal
function formatServerHealthLine({
  name,
  server,
  status,
}: McpServerHealth): string | null {
  if (server.type === 'sse') return `${name}: ${server.url} (SSE) - ${status}`
  if (server.type === 'http') return `${name}: ${server.url} (HTTP) - ${status}`
  if (server.type === 'claudeai-proxy')
    return `${name}: ${server.url} - ${status}`
  if (!server.type || server.type === 'stdio') {
    const args = Array.isArray(server.args) ? server.args : []
    return `${name}: ${server.command} ${args.join(' ')} - ${status}`
  }
  return null
}

function McpServerHealthList({
  promise,
}: {
  promise: Promise<McpServerHealth[]>
}): React.ReactNode {
  const results = use(promise)
  const lines = results.map(formatServerHealthLine).filter(isPresent)
  return (
    <RenderOnceAndExit>
      <Text>{lines.join('\n')}</Text>
    </RenderOnceAndExit>
  )
}

function isPresent(line: string | null): line is string {
  return line !== null
}

// mcp list (lines 4641–4688)
export async function mcpListHandler(root: Root): Promise<void> {
  logEvent('tengu_mcp_list', {})
  const { servers: configs } = await getAllMcpConfigs()
  logFeatureOk('cli_mcp_list')
  // Problems in the config files are listed below the servers
  const parsingWarnings = <McpParsingWarnings />
  if (Object.keys(configs).length === 0) {
    root.render(
      <RenderOnceAndExit>
        <Box flexDirection="column">
          <Text>
            No MCP servers configured. Use `claude mcp add` to add a server.
          </Text>
          {parsingWarnings}
        </Box>
      </RenderOnceAndExit>,
    )
    await root.waitUntilExit()
    // Use gracefulShutdown to properly clean up MCP server connections
    // (process.exit bypasses cleanup handlers, leaving child processes orphaned)
    await gracefulShutdown(0)
    return
  }

  // Check servers concurrently
  const results = pMap(
    Object.entries(configs),
    async ([name, server]) => ({
      name,
      server,
      status: await checkMcpServerHealth(name, server),
    }),
    { concurrency: getMcpServerConnectionBatchSize() },
  )
  root.render(
    <Suspense fallback={<Text>Checking MCP server health…{'\n\n'}</Text>}>
      <Box flexDirection="column">
        <McpServerHealthList promise={results} />
        {parsingWarnings}
      </Box>
    </Suspense>,
  )
  await root.waitUntilExit()
  // Use gracefulShutdown to properly clean up MCP server connections
  // (process.exit bypasses cleanup handlers, leaving child processes orphaned)
  await gracefulShutdown(0)
}

// mcp get (lines 4694–4786)
export async function mcpGetHandler(root: Root, name: string): Promise<void> {
  logEvent('tengu_mcp_get', {
    name: name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  const server = getMcpConfigByName(name)
  if (!server) {
    const { servers: allServers } = await getAllMcpConfigs()
    const configured = Object.keys(allServers).sort()
    logFeatureBad('cli_mcp_get', 'cli_mcp_get_not_found')
    return cliError(
      configured.length > 0
        ? `No MCP server found with name: "${name}". Configured servers: ${configured.join(', ')}`
        : `No MCP server found with name: "${name}". No MCP servers are configured.`,
    )
  }

  // Check server health
  const status = await checkMcpServerHealth(name, server)
  const lines = [
    `${name}:`,
    `  Scope: ${getScopeLabel(server.scope)}`,
    `  Status: ${status}`,
  ]

  // Intentionally excluding sse-ide servers here since they're internal
  if (server.type === 'sse' || server.type === 'http') {
    lines.push(`  Type: ${server.type}`)
    lines.push(`  URL: ${server.url}`)
    if (server.headers) {
      lines.push('  Headers:')
      for (const [key, value] of Object.entries(server.headers)) {
        lines.push(`    ${key}: ${value}`)
      }
    }
    if (server.oauth?.clientId || server.oauth?.callbackPort) {
      const parts: string[] = []
      if (server.oauth.clientId) {
        parts.push('client_id configured')
        const clientConfig = await getMcpClientConfig(name, server)
        if (clientConfig?.clientSecret) parts.push('client_secret configured')
      }
      if (server.oauth.callbackPort)
        parts.push(`callback_port ${server.oauth.callbackPort}`)
      lines.push(`  OAuth: ${parts.join(', ')}`)
    }
  } else if (server.type === 'stdio') {
    lines.push('  Type: stdio')
    lines.push(`  Command: ${server.command}`)
    const args = Array.isArray(server.args) ? server.args : []
    lines.push(`  Args: ${args.join(' ')}`)
    if (server.env) {
      lines.push('  Environment:')
      for (const [key, value] of Object.entries(server.env)) {
        lines.push(`    ${key}=${value}`)
      }
    }
  }
  lines.push('')
  lines.push(
    `To remove this server, run: claude mcp remove "${name}" -s ${server.scope}`,
  )
  logFeatureOk('cli_mcp_get')
  root.render(
    <RenderOnceAndExit>
      <Text>{lines.join('\n')}</Text>
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
  // Use gracefulShutdown to properly clean up MCP server connections
  // (process.exit bypasses cleanup handlers, leaving child processes orphaned)
  await gracefulShutdown(0)
}

// mcp add-json (lines 4801–4870)
export async function mcpAddJsonHandler(
  root: Root,
  name: string,
  json: string,
  options: { scope?: string; clientSecret?: true },
): Promise<void> {
  let scope: ReturnType<typeof ensureConfigScope>
  let transportType: string
  try {
    scope = ensureConfigScope(options.scope)
    const parsedJson = safeParseJSON(json)

    // Read secret before writing config so cancellation doesn't leave partial state
    const needsSecret =
      options.clientSecret &&
      parsedJson &&
      typeof parsedJson === 'object' &&
      'type' in parsedJson &&
      (parsedJson.type === 'sse' ||
        parsedJson.type === 'http' ||
        parsedJson.type === 'streamable-http') &&
      'url' in parsedJson &&
      typeof parsedJson.url === 'string' &&
      'oauth' in parsedJson &&
      parsedJson.oauth &&
      typeof parsedJson.oauth === 'object' &&
      'clientId' in parsedJson.oauth
    const clientSecret = needsSecret ? await readClientSecret() : undefined

    await addMcpConfig(name, parsedJson, scope)

    transportType =
      parsedJson && typeof parsedJson === 'object' && 'type' in parsedJson
        ? String(parsedJson.type || 'stdio')
        : 'stdio'
    if (transportType === 'streamable-http') transportType = 'http'

    if (
      clientSecret &&
      parsedJson &&
      typeof parsedJson === 'object' &&
      'type' in parsedJson &&
      (parsedJson.type === 'sse' ||
        parsedJson.type === 'http' ||
        parsedJson.type === 'streamable-http') &&
      'url' in parsedJson &&
      typeof parsedJson.url === 'string'
    ) {
      const saved = await saveMcpClientSecret(
        name,
        {
          type: parsedJson.type === 'sse' ? 'sse' : 'http',
          url: parsedJson.url,
        },
        clientSecret,
      )
      if (!saved.success) {
        process.stderr.write(
          `Server added, but the client secret could not be stored${saved.warning ? ` (${saved.warning})` : ''}. Re-run with --client-secret once secure storage is available.\n`,
        )
      }
    }

    logEvent('tengu_mcp_add', {
      scope:
        scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      source:
        'json' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      type: transportType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  } catch (error) {
    logFeatureBad('cli_mcp_add_json', 'cli_mcp_add_json_failed')
    return cliError(errorMessage(error))
  }

  logFeatureOk('cli_mcp_add_json')
  root.render(
    <RenderOnceAndExit>
      <Text>
        Added {transportType} MCP server {name} to {scope} config
      </Text>
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
}

// mcp add-from-claude-desktop (lines 4881–4927)
export async function mcpAddFromDesktopHandler(options: {
  scope?: string
}): Promise<void> {
  try {
    const scope = ensureConfigScope(options.scope)
    const platform = getPlatform()

    logEvent('tengu_mcp_add', {
      scope:
        scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      platform:
        platform as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      source:
        'desktop' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })

    const { readClaudeDesktopMcpServers } = await import(
      '../../utils/claudeDesktop.js'
    )
    const servers = await readClaudeDesktopMcpServers()

    if (Object.keys(servers).length === 0) {
      logFeatureOk('cli_mcp_add_from_desktop')
      cliOk(
        'No MCP servers found in Claude Desktop configuration or configuration file does not exist.',
      )
    }

    logFeatureOk('cli_mcp_add_from_desktop')
    const { unmount } = await render(
      <AppStateProvider>
        <KeybindingSetup>
          <MCPServerDesktopImportDialog
            servers={servers}
            scope={scope}
            onDone={() => {
              unmount()
            }}
          />
        </KeybindingSetup>
      </AppStateProvider>,
      { exitOnCtrlC: true },
    )
  } catch (error) {
    logFeatureBad('cli_mcp_add_from_desktop', 'cli_mcp_add_from_desktop_failed')
    cliError(errorMessage(error))
  }
}

// mcp reset-project-choices (lines 4935–4952)
export async function mcpResetChoicesHandler(root: Root): Promise<void> {
  logEvent('tengu_mcp_reset_mcpjson_choices', {})
  saveCurrentProjectConfig(current => ({
    ...current,
    enabledMcpjsonServers: [],
    disabledMcpjsonServers: [],
    enableAllProjectMcpServers: false,
  }))
  logFeatureOk('cli_mcp_reset_choices')
  root.render(
    <RenderOnceAndExit>
      <Box flexDirection="column">
        <Text>
          All project-scoped (.mcp.json) server approvals and rejections have
          been reset.
        </Text>
        <Text>
          You will be prompted for approval next time you start Claude Code.
        </Text>
      </Box>
    </RenderOnceAndExit>,
  )
  await root.waitUntilExit()
}
