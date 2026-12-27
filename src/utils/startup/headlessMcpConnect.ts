/**
 * Print-mode MCP connection at startup: --mcp-config servers and claude.ai
 * connectors (with plugin / manual-server dedup) side by side, each under a
 * bounded wait. Extracted from main.tsx's headless path; state is read and
 * written through the caller's store.
 */
import pickBy from 'lodash-es/pickBy.js'
import uniqBy from 'lodash-es/uniqBy.js'
import { setMcpConnectNonBlocking } from '../../bootstrap/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  areMcpConfigsEqual,
  clearServerCache,
  connectToServer,
  countUnsettledAfter,
  getMcpToolsCommandsAndResources,
  getServerCacheKey,
} from '../../services/mcp/client.js'
import {
  areSuppressedConnectorsEqual,
  dedupClaudeAiMcpServers,
  getMcpServerSignature,
} from '../../services/mcp/config.js'
import { getMcpConnectTimeoutMs } from '../../services/mcp/timeouts.js'
import type {
  MCPServerConnection,
  ScopedMcpServerConfig,
} from '../../services/mcp/types.js'
import {
  excludeCommandsByServer,
  excludeResourcesByServer,
  isRetryableConnectionFailure,
} from '../../services/mcp/utils.js'
import type { AppState } from '../../state/AppStateStore.js'
import type { Command } from '../../commands.js'
import type { Tool } from '../../Tool.js'
import { logForDebugging } from '../debug.js'
import { isEnvDefinedFalsy, isEnvTruthy } from '../envUtils.js'
import { sleep } from '../sleep.js'
import { profileCheckpoint } from '../startupProfiler.js'

export type HeadlessMcpState = {
  getClients: () => readonly MCPServerConnection[]
  applyMcpUpdate: (update: (mcp: AppState['mcp']) => AppState['mcp']) => void
}

// Upper bound on waiting for the claude.ai connector config fetch
const CLAUDE_AI_CONFIG_TIMEOUT_MS = 1_000
const REMOTE_RETRY_BACKOFF_MS = [500, 1500, 4000]

export function createHeadlessMcpConnector(opts: {
  regularMcpConfigs: Record<string, ScopedMcpServerConfig>
  claudeaiConfigPromise: Promise<Record<string, ScopedMcpServerConfig>>
  state: HeadlessMcpState
  nonBlocking?: boolean
}): { connect: () => Promise<void> } {
  const { regularMcpConfigs, claudeaiConfigPromise, state } = opts
  // Non-blocking: don't wait for MCP; servers keep connecting in the
  // background and show up on a later turn. `alwaysLoad` servers are waited
  // for anyway. A false MCP_CONNECTION_NONBLOCKING always blocks; otherwise
  // the env var or the caller's `nonBlocking` turns it on.
  const mcpNonBlocking = isEnvDefinedFalsy(
    process.env.MCP_CONNECTION_NONBLOCKING,
  )
    ? false
    : isEnvTruthy(process.env.MCP_CONNECTION_NONBLOCKING) ||
      (opts.nonBlocking ?? false)
  setMcpConnectNonBlocking(mcpNonBlocking)
  const midTurnRefresh = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_ashen_kelp',
    false,
  )
  const deferConnect = mcpNonBlocking && midTurnRefresh
  const requiredConfigs = pickBy(
    regularMcpConfigs,
    config => config.alwaysLoad === true,
  )
  const otherConfigs = pickBy(
    regularMcpConfigs,
    config => config.alwaysLoad !== true,
  )
  const hasRequired = Object.keys(requiredConfigs).length > 0
  // Zero-server case is free via the early return in connectMcpBatch.
  // Connectors parallelize inside getMcpToolsCommandsAndResources
  // (processBatched with Promise.all). claude.ai's fetch was kicked off
  // early in main.tsx so only residual time blocks below. --bare skips
  // claude.ai entirely for perf-sensitive scripts.
  async function connect(): Promise<void> {
    // The --mcp-config servers and the claude.ai connectors are timed apart
    profileCheckpoint('before_mcp_connect_user')
    profileCheckpoint('before_mcp_connect_connector')
    const userConnect = Promise.all([
      ...(hasRequired
        ? [
            awaitMcpConnect(
              false,
              () =>
                connectMcpBatch(requiredConfigs, 'regular-required', state),
              '--mcp-config alwaysLoad servers',
            ),
          ]
        : []),
      awaitMcpConnect(
        mcpNonBlocking,
        () => connectMcpBatch(otherConfigs, 'regular', state, deferConnect),
        '--mcp-config servers',
      ),
    ]).then(() => profileCheckpoint('after_mcp_connect_user'))
    const connectorConnect = awaitMcpConnect(
      mcpNonBlocking,
      () =>
        claudeaiConfigPromise.then(claudeaiConfigs =>
          connectClaudeAiConnectors({
            claudeaiConfigs,
            regularMcpConfigs,
            state,
            deferConnect,
          }),
        ),
      'claude.ai connectors',
    ).then(() => profileCheckpoint('after_mcp_connect_connector'))
    await Promise.all([userConnect, connectorConnect])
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
  defer = false,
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
  const start = () =>
    void getMcpToolsCommandsAndResources(update => {
      applyServerUpdate(state, update)
      markReady.get(update.client.name)?.()
    }, configs)
      .catch(err => logForDebugging(`[MCP] ${label} connect error: ${err}`))
      .finally(() => {
        for (const resolve of markReady.values()) resolve()
        if (
          getFeatureValue_CACHED_MAY_BE_STALE(
            'tengu_mcp_retry_failed_remote',
            true,
          )
        ) {
          retryFailedRemoteServers(configs, state).catch(err =>
            logForDebugging(`[MCP] ${label} retry error: ${err}`),
          )
        }
      })
  if (defer) setImmediate(start)
  else start()
  return serverReady
}

// Write one server's connection result into the headless store. A result for a
// server that is no longer in the store, or whose config there differs, is
// dropped, closing its connection.
function applyServerUpdate(
  state: HeadlessMcpState,
  update: {
    client: MCPServerConnection
    tools: Tool[]
    commands: Command[]
  },
): void {
  const { client, tools, commands } = update
  // Runs once the store has been updated
  let closeDropped: (() => void) | undefined
  state.applyMcpUpdate(mcp => {
    const current = mcp.clients.find(c => c.name === client.name)
    if (!current || !areMcpConfigsEqual(current.config, client.config)) {
      if (client.type === 'connected') {
        closeDropped = () => {
          void client.cleanup().catch(() => {})
          void clearServerCache(client.name, client.config).catch(() => {})
        }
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
  closeDropped?.()
}

// Remote (http / sse / claudeai-proxy) servers whose connection failed with a
// retryable error get up to three more attempts, after 500 / 1500 / 4000ms of
// backoff. Which ones qualify is re-read from the store on every round.
async function retryFailedRemoteServers(
  configs: Record<string, ScopedMcpServerConfig>,
  state: HeadlessMcpState,
): Promise<void> {
  const entries = Object.entries(configs)
  const retryableEntries = () =>
    entries.filter(([name]) => {
      const client = state.getClients().find(c => c.name === name)
      return client !== undefined && isRetryableConnectionFailure(client)
    })
  if (retryableEntries().length === 0) return
  for (const backoffMs of REMOTE_RETRY_BACKOFF_MS) {
    await sleep(backoffMs)
    const failedEntries = retryableEntries()
    if (failedEntries.length === 0) {
      logForDebugging('[MCP] Retry: all remote servers recovered, stopping')
      return
    }
    logForDebugging(
      `[MCP] Retry: ${failedEntries.length} transiently-failed remote server(s) after ${backoffMs}ms backoff`,
    )
    for (const [name, config] of failedEntries) {
      connectToServer.cache.delete(getServerCacheKey(name, config))
    }
    await getMcpToolsCommandsAndResources(
      update => applyServerUpdate(state, update),
      Object.fromEntries(failedEntries),
    )
  }
  const stillFailed = retryableEntries()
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
// Resolving the batch has its own shorter cap, and the time it takes also
// counts against the servers' deadline.
async function awaitMcpConnect(
  mcpNonBlocking: boolean,
  startConnect: () => Promise<void>[] | Promise<Promise<void>[]>,
  label: string,
): Promise<void> {
  if (mcpNonBlocking) {
    // With mid-turn MCP refresh the batch starts now, so its pending entries
    // are in the store immediately; otherwise the start is deferred with
    // setImmediate. Rejections are ignored either way.
    if (getFeatureValue_CACHED_MAY_BE_STALE('tengu_ashen_kelp', false)) {
      void Promise.resolve(startConnect()).catch(() => {})
    } else {
      setImmediate(
        (start: typeof startConnect) =>
          void Promise.resolve(start()).catch(() => {}),
        startConnect,
      )
    }
    logForDebugging(`[MCP] ${label} running fully async (nonblocking)`)
    return
  }
  const connect = startConnect()
  const startedAt = Date.now()
  let serverReady: Promise<void>[]
  if (Array.isArray(connect)) {
    serverReady = connect
  } else {
    let timer: ReturnType<typeof setTimeout> | undefined
    const result = await Promise.race([
      connect,
      new Promise<'deadline'>(resolve => {
        timer = setTimeout(
          r => r('deadline'),
          CLAUDE_AI_CONFIG_TIMEOUT_MS,
          resolve,
        )
      }),
    ])
    clearTimeout(timer)
    if (result === 'deadline') {
      connect.catch(() => {})
      logForDebugging(
        `[MCP] ${label} config fetch not ready after ${CLAUDE_AI_CONFIG_TIMEOUT_MS}ms — proceeding; background connection continues`,
      )
      return
    }
    serverReady = result
  }
  const timeoutMs = getMcpConnectTimeoutMs()
  const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt))
  const notReady = await countUnsettledAfter(serverReady, remainingMs)
  if (notReady > 0) {
    logForDebugging(
      `[MCP] ${label}: ${notReady}/${serverReady.length} not ready after ${timeoutMs}ms — proceeding; background connection continues`,
    )
  }
}

// Dedup: suppress plugin MCP servers that duplicate a claude.ai
// connector (connector wins), then connect claude.ai servers.
function connectClaudeAiConnectors(opts: {
  claudeaiConfigs: Record<string, ScopedMcpServerConfig>
  regularMcpConfigs: Record<string, ScopedMcpServerConfig>
  state: HeadlessMcpState
  deferConnect: boolean
}): Promise<void>[] {
  const { claudeaiConfigs, regularMcpConfigs, state, deferConnect } = opts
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
      // servers need cleanup (see useManageMCPConnections.ts:870).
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
  const { servers: dedupedClaudeAi, suppressed } = dedupClaudeAiMcpServers(
    claudeaiConfigs,
    nonPluginConfigs,
  )
  state.applyMcpUpdate(mcp =>
    areSuppressedConnectorsEqual(
      mcp.suppressedClaudeAiConnectors ?? [],
      suppressed,
    )
      ? mcp
      : { ...mcp, suppressedClaudeAiConnectors: suppressed },
  )
  return connectMcpBatch(dedupedClaudeAi, 'claudeai', state, deferConnect)
}
