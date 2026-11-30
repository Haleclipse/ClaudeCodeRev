/**
 * Print-mode MCP connection at startup: --mcp-config servers first, then
 * claude.ai connectors (with plugin / manual-server dedup), each under a
 * bounded wait. Extracted from main.tsx's headless path; state is read and
 * written through the caller's store.
 */
import pickBy from 'lodash-es/pickBy.js'
import uniqBy from 'lodash-es/uniqBy.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  clearServerCache,
  connectToServer,
  countUnsettledAfter,
  getMcpToolsCommandsAndResources,
  getServerCacheKey,
} from '../../services/mcp/client.js'
import {
  dedupClaudeAiMcpServers,
  getMcpServerSignature,
} from '../../services/mcp/config.js'
import type {
  MCPServerConnection,
  ScopedMcpServerConfig,
} from '../../services/mcp/types.js'
import {
  excludeCommandsByServer,
  excludeResourcesByServer,
} from '../../services/mcp/utils.js'
import type { AppState } from '../../state/AppStateStore.js'
import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import { sleep } from '../sleep.js'

export type HeadlessMcpState = {
  getClients: () => readonly MCPServerConnection[]
  applyMcpUpdate: (update: (mcp: AppState['mcp']) => AppState['mcp']) => void
}

const MCP_CONNECT_TIMEOUT_MS = 5_000
const REMOTE_RETRY_BACKOFF_MS = [500, 1500, 4000]
const RETRYABLE_REMOTE_TYPES = new Set(['http', 'sse', 'claudeai-proxy'])

export function createHeadlessMcpConnector(opts: {
  regularMcpConfigs: Record<string, ScopedMcpServerConfig>
  claudeaiConfigPromise: Promise<Record<string, ScopedMcpServerConfig>>
  state: HeadlessMcpState
}): { connect: () => Promise<void> } {
  const { regularMcpConfigs, claudeaiConfigPromise, state } = opts
  // MCP_CONNECTION_NONBLOCKING: don't wait for MCP at all; servers keep
  // connecting in the background and show up on a later turn.
  const mcpNonBlocking = isEnvTruthy(process.env.MCP_CONNECTION_NONBLOCKING)
  // Zero-server case is free via the early return in connectMcpBatch.
  // Connectors parallelize inside getMcpToolsCommandsAndResources
  // (processBatched with Promise.all). claude.ai's fetch was kicked off
  // early in main.tsx so only residual time blocks below. --bare skips
  // claude.ai entirely for perf-sensitive scripts.
  async function connect(): Promise<void> {
    await awaitMcpConnect(
      mcpNonBlocking,
      connectMcpBatch(regularMcpConfigs, 'regular', state),
      '--mcp-config servers',
    )
    const claudeaiConnect = claudeaiConfigPromise.then(claudeaiConfigs =>
      connectClaudeAiConnectors({ claudeaiConfigs, regularMcpConfigs, state }),
    )
    await awaitMcpConnect(
      mcpNonBlocking,
      claudeaiConnect,
      'claude.ai connectors',
    )
  }
  return { connect }
}

// Per-server incremental push into the headless store. Mirrors
// useManageMCPConnections — push pending first (so ToolSearch's
// pending-check at ToolSearchTool.ts:334 sees them), then replace with
// connected/failed as each server settles.
// Returns one promise per server, resolved when that server first
// reports (or when the whole batch ends).
function connectMcpBatch(
  configs: Record<string, ScopedMcpServerConfig>,
  label: string,
  state: HeadlessMcpState,
): Promise<void>[] {
  const names = Object.keys(configs)
  if (names.length === 0) return []
  state.applyMcpUpdate(mcp => ({
    ...mcp,
    clients: [
      ...mcp.clients,
      ...Object.entries(configs).map(([name, config]) => ({
        name,
        type: 'pending' as const,
        config,
      })),
    ],
  }))
  const markReady = new Map<string, () => void>()
  const serverReady = names.map(
    name => new Promise<void>(resolve => markReady.set(name, resolve)),
  )
  void getMcpToolsCommandsAndResources(({ client, tools, commands }) => {
    state.applyMcpUpdate(mcp => ({
      ...mcp,
      clients: mcp.clients.some(c => c.name === client.name)
        ? mcp.clients.map(c => (c.name === client.name ? client : c))
        : [...mcp.clients, client],
      tools: uniqBy([...mcp.tools, ...tools], 'name'),
      commands: uniqBy([...mcp.commands, ...commands], 'name'),
    }))
    markReady.get(client.name)?.()
  }, configs)
    .catch(err => logForDebugging(`[MCP] ${label} connect error: ${err}`))
    .finally(() => {
      for (const resolve of markReady.values()) resolve()
      if (
        getFeatureValue_CACHED_MAY_BE_STALE('tengu_mcp_retry_failed_remote', true)
      ) {
        retryFailedRemoteServers(configs, state).catch(err =>
          logForDebugging(`[MCP] ${label} retry error: ${err}`),
        )
      }
    })
  return serverReady
}

// Remote (http / sse / claudeai-proxy) servers that failed to connect get up
// to three more attempts, after 500 / 1500 / 4000ms of backoff.
async function retryFailedRemoteServers(
  configs: Record<string, ScopedMcpServerConfig>,
  state: HeadlessMcpState,
): Promise<void> {
  const remoteEntries = Object.entries(configs).filter(([_name, config]) =>
    RETRYABLE_REMOTE_TYPES.has(config.type ?? ''),
  )
  if (remoteEntries.length === 0) return
  for (const backoffMs of REMOTE_RETRY_BACKOFF_MS) {
    await sleep(backoffMs)
    const failedEntries = remoteEntries.filter(([name]) =>
      state.getClients().some(c => c.name === name && c.type === 'failed'),
    )
    if (failedEntries.length === 0) {
      logForDebugging('[MCP] Retry: all remote servers connected, stopping')
      return
    }
    logForDebugging(
      `[MCP] Retry: ${failedEntries.length} failed remote server(s) after ${backoffMs}ms backoff`,
    )
    for (const [name, config] of failedEntries) {
      connectToServer.cache.delete(getServerCacheKey(name, config))
    }
    const failedConfigs = Object.fromEntries(failedEntries)
    await getMcpToolsCommandsAndResources(({ client, tools, commands }) => {
      state.applyMcpUpdate(mcp => {
        if (!mcp.clients.some(c => c.name === client.name)) {
          if (client.type === 'connected') {
            void clearServerCache(client.name, client.config).catch(() => {})
          }
          return mcp
        }
        return {
          ...mcp,
          clients: mcp.clients.map(c => (c.name === client.name ? client : c)),
          tools: uniqBy([...mcp.tools, ...tools], 'name'),
          commands: uniqBy([...mcp.commands, ...commands], 'name'),
        }
      })
    }, failedConfigs)
  }
  const stillFailed = remoteEntries.filter(([name]) =>
    state.getClients().some(c => c.name === name && c.type === 'failed'),
  )
  if (stillFailed.length > 0) {
    logForDebugging(
      `[MCP] Retry: ${stillFailed.length} remote server(s) still failed after all retries: ${stillFailed.map(([name]) => name).join(', ')}`,
    )
  }
}

// Bounded wait — #23725 made MCP connect blocking so single-turn -p
// sees configured tools (SDK init message and turn-1 tool list both
// need them), but with 40+ slow connectors tengu_startup_perf p99
// climbed to 76s. Servers that haven't reported by the deadline are
// counted and skipped; their connections keep running and update
// the headless store in the background so turn 2+ still sees those servers.
// One deadline covers both resolving the batch and the servers in it.
async function awaitMcpConnect(
  mcpNonBlocking: boolean,
  connect: Promise<void>[] | Promise<Promise<void>[]>,
  label: string,
): Promise<void> {
  if (mcpNonBlocking) {
    Promise.resolve(connect).catch(() => {})
    logForDebugging(
      `[MCP] ${label} running fully async (MCP_CONNECTION_NONBLOCKING)`,
    )
    return
  }
  const startedAt = Date.now()
  let serverReady: Promise<void>[]
  if (Array.isArray(connect)) {
    serverReady = connect
  } else {
    let timer: ReturnType<typeof setTimeout> | undefined
    const result = await Promise.race([
      connect,
      new Promise<'deadline'>(resolve => {
        timer = setTimeout(r => r('deadline'), MCP_CONNECT_TIMEOUT_MS, resolve)
      }),
    ])
    clearTimeout(timer)
    if (result === 'deadline') {
      connect.catch(() => {})
      logForDebugging(
        `[MCP] ${label} not ready after ${MCP_CONNECT_TIMEOUT_MS}ms — proceeding; background connection continues`,
      )
      return
    }
    serverReady = result
  }
  const remainingMs = Math.max(
    0,
    MCP_CONNECT_TIMEOUT_MS - (Date.now() - startedAt),
  )
  const notReady = await countUnsettledAfter(serverReady, remainingMs)
  if (notReady > 0) {
    logForDebugging(
      `[MCP] ${label}: ${notReady}/${serverReady.length} not ready after ${MCP_CONNECT_TIMEOUT_MS}ms — proceeding; background connection continues`,
    )
  }
}

// Dedup: suppress plugin MCP servers that duplicate a claude.ai
// connector (connector wins), then connect claude.ai servers.
function connectClaudeAiConnectors(opts: {
  claudeaiConfigs: Record<string, ScopedMcpServerConfig>
  regularMcpConfigs: Record<string, ScopedMcpServerConfig>
  state: HeadlessMcpState
}): Promise<void>[] {
  const { claudeaiConfigs, regularMcpConfigs, state } = opts
  if (Object.keys(claudeaiConfigs).length > 0) {
    const claudeaiSigs = new Set<string>()
    for (const config of Object.values(claudeaiConfigs)) {
      const sig = getMcpServerSignature(config)
      if (sig) claudeaiSigs.add(sig)
    }
    const suppressed = new Set<string>()
    for (const [name, config] of Object.entries(regularMcpConfigs)) {
      if (!name.startsWith('plugin:')) continue
      const sig = getMcpServerSignature(config)
      if (sig && claudeaiSigs.has(sig)) suppressed.add(name)
    }
    if (suppressed.size > 0) {
      logForDebugging(
        `[MCP] Lazy dedup: suppressing ${suppressed.size} plugin server(s) that duplicate claude.ai connectors: ${[...suppressed].join(', ')}`,
      )
      // Disconnect before filtering from state. Only connected
      // servers need cleanup — clearServerCache on a never-connected
      // server triggers a real connect just to kill it (memoize
      // cache-miss path, see useManageMCPConnections.ts:870).
      for (const c of state.getClients()) {
        if (!suppressed.has(c.name) || c.type !== 'connected') continue
        c.client.onclose = undefined
        void clearServerCache(c.name, c.config).catch(() => {})
      }
      state.applyMcpUpdate(mcp => {
        let { clients, tools, commands, resources } = mcp
        clients = clients.filter(c => !suppressed.has(c.name))
        tools = tools.filter(
          t => !t.mcpInfo || !suppressed.has(t.mcpInfo.serverName),
        )
        for (const name of suppressed) {
          commands = excludeCommandsByServer(commands, name)
          resources = excludeResourcesByServer(resources, name)
        }
        return { ...mcp, clients, tools, commands, resources }
      })
    }
  }
  // Suppress claude.ai connectors that duplicate an enabled
  // manual server (URL-signature match). Plugin dedup above only
  // handles `plugin:*` keys; this catches manual `.mcp.json` entries.
  // plugin:* must be excluded here — step 1 already suppressed
  // those (claude.ai wins); leaving them in suppresses the
  // connector too, and neither survives (gh-39974).
  const nonPluginConfigs = pickBy(
    regularMcpConfigs,
    (_, n) => !n.startsWith('plugin:'),
  )
  const { servers: dedupedClaudeAi } = dedupClaudeAiMcpServers(
    claudeaiConfigs,
    nonPluginConfigs,
  )
  return connectMcpBatch(dedupedClaudeAi, 'claudeai', state)
}
