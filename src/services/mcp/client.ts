import { feature } from 'bun:bundle'
import type {
  ContentBlockParam,
  MessageParam,
} from '@anthropic-ai/sdk/resources/index.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  SSEClientTransport,
  type SSEClientTransportOptions,
} from '@modelcontextprotocol/sdk/client/sse.js'
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  createFetchWithInit,
  type FetchLike,
  type Transport,
} from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  type CallToolResult,
  CallToolResultSchema,
  ElicitRequestSchema,
  type ElicitRequestURLParams,
  ElicitRequestURLParamsSchema,
  type ElicitResult,
  ErrorCode,
  type JSONRPCMessage,
  type ListPromptsResult,
  ListPromptsResultSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesResultSchema,
  ListRootsRequestSchema,
  type ListToolsResult,
  ListToolsResultSchema,
  McpError,
  type PromptMessage,
  type ResourceLink,
  type ToolExecution,
} from '@modelcontextprotocol/sdk/types.js'
import mapValues from 'lodash-es/mapValues.js'
import memoize from 'lodash-es/memoize.js'
import zipObject from 'lodash-es/zipObject.js'
import pMap from 'p-map'
import {
  getOriginalCwd,
  getProjectRoot,
  getSessionId,
} from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'
import {
  DEFAULT_IMAGE_LIMITS,
  type ImageLimits,
} from '../../constants/apiLimits.js'
import { getOauthConfig } from '../../constants/oauth.js'
import { PRODUCT_URL } from '../../constants/product.js'
import { MAX_MCP_RESULT_SIZE_CHARS_OVERRIDE } from '../../constants/toolLimits.js'
import type { RequestDialog } from '../../dialogs/dialogContract.js'
import { mcpUrlElicitationDialog } from '../../dialogs/elicitationKind.js'
import { registerMCPClientAccessors } from '../../skills/mcpSkillBuilders.js'
import type { AppState } from '../../state/AppStateStore.js'
import {
  type Tool,
  type ToolCallProgress,
  toolMatchesName,
} from '../../Tool.js'
import { ListMcpResourcesTool } from '../../tools/ListMcpResourcesTool/ListMcpResourcesTool.js'
import { type MCPProgress, MCPTool } from '../../tools/MCPTool/MCPTool.js'
import {
  createMcpAuthTool,
  createMcpCompleteAuthTool,
} from '../../tools/McpAuthTool/McpAuthTool.js'
import { ReadMcpResourceTool } from '../../tools/ReadMcpResourceTool/ReadMcpResourceTool.js'
import { trackMcpPrCreation } from '../../tools/shared/mcpPrTracking.js'
import { createAbortController } from '../../utils/abortController.js'
import { count } from '../../utils/array.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getClaudeAIOAuthTokens,
  handleOAuth401Error,
} from '../../utils/auth.js'
import { quote } from '../../utils/bash/shellQuote.js'
import { registerCleanup } from '../../utils/cleanupRegistry.js'
import { detectCodeIndexingFromMcpServerName } from '../../utils/codeIndexing.js'
import { logForDebugging } from '../../utils/debug.js'
import { isEnvDefinedFalsy, isEnvTruthy } from '../../utils/envUtils.js'
import {
  errorMessage,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../../utils/errors.js'
import { getMCPUserAgent } from '../../utils/http.js'
import { maybeNotifyIDEConnected } from '../../utils/ide.js'
import { maybeResizeAndDownsampleImageBlock } from '../../utils/imageResizer.js'
import { logMCPDebug, logMCPError } from '../../utils/log.js'
import {
  getBinaryBlobSavedMessage,
  getFormatDescription,
  getLargeOutputInstructions,
  isMcpSubagentPromptEnabled,
  persistBinaryContent,
} from '../../utils/mcpOutputStorage.js'
import {
  getContentSizeEstimate,
  type MCPToolResult,
  mcpContentNeedsTruncation,
  stripTextMeta,
  truncateMcpContentIfNeeded,
} from '../../utils/mcpValidation.js'
import { WebSocketTransport } from '../../utils/mcpWebSocketTransport.js'
import { memoizeWithLRU } from '../../utils/memoize.js'
import { THIRD_PARTY_NAME } from '../../utils/messageAttribution.js'
import { getImageLimits } from '../../utils/model/imageLimits.js'
import { isFirstPartyProvider } from '../../utils/model/providers.js'
import { getWebSocketTLSOptions } from '../../utils/mtls.js'
import { parsePluginIdentifier } from '../../utils/plugins/pluginIdentifier.js'
import {
  getProxyFetchOptions,
  getWebSocketProxyUrl,
} from '../../utils/proxy.js'
import { stripUrlSecrets } from '../../utils/redact.js'
import { recursivelySanitizeUnicode } from '../../utils/sanitization.js'
import { trackChildProcess } from '../../utils/sdkMemoryTelemetry.js'
import { getSessionIngressAuthToken } from '../../utils/sessionIngressAuth.js'
import { textBefore } from '../../utils/stringUtils.js'
import {
  shouldUseMcpAllowlistEnv,
  subprocessEnv,
  egressGatewayEnv,
} from '../../utils/subprocessEnv.js'
import { logOTelEvent } from '../../utils/telemetry/events.js'
import {
  getTelemetryPluginScope,
  hashPluginId,
  isAnthropicControlledScope,
} from '../../utils/telemetry/pluginTelemetry.js'
import { getTraceparent } from '../../utils/telemetry/sessionTracing.js'
import {
  isPersistError,
  persistToolResult,
} from '../../utils/toolResultStorage.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import {
  isAnalyticsToolDetailsLoggingEnabled,
  isToolDetailsLoggingEnabled,
} from '../analytics/metadata.js'
import {
  HTTP_BODY_OVERFLOW_MARKER,
  wrapFetchWithBodyLimit,
} from './boundedHttpBody.js'
import {
  BoundedStdioClientTransport,
  StdoutOverflowError,
} from './boundedStdioTransport.js'
import {
  runElicitationHooks,
  runElicitationResultHooks,
} from './elicitationHandler.js'
import { buildMcpToolName } from './mcpStringUtils.js'
import { isMcpTasksEnabled } from './mcpTasksEnabled.js'
import { normalizeNameForMCP } from './normalization.js'
import { getConnectionTimeoutMs } from './timeouts.js'
import { getLoggingSafeMcpBaseUrl } from './utils.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const fetchMcpSkillsForClient = feature('MCP_SKILLS')
  ? (
      require('../../skills/mcpSkills.js') as typeof import('../../skills/mcpSkills.js')
    ).fetchMcpSkillsForClient
  : null

import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import type { AssistantMessage } from 'src/types/message.js'
/* eslint-enable @typescript-eslint/no-require-imports */
import {
  getSlackSendToolOverrides,
  isSlackSendTool,
} from '../../tools/MCPTool/slackSendOverrides.js'
import { clearKeychainCache } from '../../utils/secureStorage/macOsKeychainHelpers.js'
import { sleep } from '../../utils/sleep.js'
import type { TaskRegistry } from '../../utils/task/framework.js'
import {
  ClaudeAuthProvider,
  clearTokenlessOAuthEntry,
  wrapFetchWithStepUpDetection,
} from './auth.js'
import {
  hasMcpDiscoveryButNoToken,
  readMcpOAuthTokens,
} from './authStorage.js'
import { markClaudeAiMcpConnected } from './claudeai.js'
import {
  getAllMcpConfigs,
  isMcpServerDisabled,
  isSessionIngressProxyUrl,
} from './config.js'
import { getMcpServerHeaders } from './headersHelper.js'
import { SdkControlClientTransport } from './SdkControlTransport.js'
import type {
  ConnectedMCPServer,
  MCPServerConnection,
  McpSdkServerConfig,
  ScopedMcpServerConfig,
  ServerResource,
  ServerResourceTemplate,
} from './types.js'

/**
 * Custom error class to indicate that an MCP tool call failed due to
 * authentication issues (e.g., expired OAuth token returning 401).
 * This error should be caught at the tool execution layer to update
 * the client's status to 'needs-auth'.
 */
export class McpAuthError extends Error {
  serverName: string
  constructor(serverName: string, message: string) {
    super(message)
    this.name = 'McpAuthError'
    this.serverName = serverName
  }
}

/**
 * Thrown when an MCP session has expired and the connection cache has been cleared.
 * The caller should get a fresh client via ensureConnectedClient and retry.
 */
export class McpSessionExpiredError extends Error {
  constructor(serverName: string) {
    super(`MCP server "${serverName}" session expired`)
    this.name = 'McpSessionExpiredError'
  }
}

/**
 * Thrown when an MCP tool returns `isError: true`. Carries the result's `_meta`
 * so SDK consumers can still receive it — per the MCP spec, `_meta` is on the
 * base Result type and is valid on error results.
 */
export class McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  constructor(
    message: string,
    telemetryMessage: string,
    readonly mcpMeta?: { _meta?: Record<string, unknown> },
  ) {
    super(message, telemetryMessage)
    this.name = 'McpToolCallError'
  }
}

/**
 * Marks a connected MCP server as needing authentication.
 */
export function markMcpServerNeedsAuth(
  serverName: string,
  setAppState: (f: (prevState: AppState) => AppState) => void,
): void {
  setAppState(prevState => {
    const existingClientIndex = prevState.mcp.clients.findIndex(
      c => c.name === serverName,
    )
    if (existingClientIndex === -1) {
      return prevState
    }
    const existingClient = prevState.mcp.clients[existingClientIndex]
    // Don't update if client was disabled or already needs auth
    if (!existingClient || existingClient.type !== 'connected') {
      return prevState
    }
    const updatedClients = [...prevState.mcp.clients]
    updatedClients[existingClientIndex] = {
      name: serverName,
      type: 'needs-auth' as const,
      config: existingClient.config,
    }
    return {
      ...prevState,
      mcp: { ...prevState.mcp, clients: updatedClients },
    }
  })
}

/**
 * Detects whether an error is an MCP "Session not found" error (HTTP 404 with
 * JSON-RPC code -32001 or `mcp_session_terminated` in the body).
 * Per the MCP spec, servers return 404 when a session ID is no longer valid.
 * We check both signals to avoid false positives from generic 404s (wrong URL, server gone, etc.).
 */
export function isMcpSessionExpiredError(error: Error): boolean {
  if (error instanceof McpSessionExpiredError) return true
  const httpStatus =
    'code' in error ? (error as Error & { code?: number }).code : undefined
  if (httpStatus !== 404) {
    return false
  }
  // The SDK embeds the response body text in the error message.
  // MCP servers return: {"error":{"code":-32001,"message":"Session not found"},...}
  // Check for the JSON-RPC error code to distinguish from generic web server 404s.
  return (
    error.message.includes('"code":-32001') ||
    error.message.includes('"code": -32001') ||
    error.message.includes('"mcp_session_terminated"')
  )
}

/**
 * Whether a transport error means the connection is gone.
 */
function isTerminalConnectionError(error: Error): boolean {
  if (error.name === 'AbortError') return true
  const msg = error.message
  return (
    msg.includes('ECONNRESET') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('EPIPE') ||
    msg.includes('EHOSTUNREACH') ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('Body Timeout Error') ||
    /\bterminated\b/.test(msg) ||
    // SDK SSE reconnection intermediate errors — may be wrapped around the
    // actual network error, so the substrings above won't match
    msg.includes('SSE stream disconnected') ||
    msg.includes('Failed to reconnect SSE stream')
  )
}

/**
 * Default timeout for MCP tool calls (effectively infinite - ~27.8 hours).
 */
const DEFAULT_MCP_TOOL_TIMEOUT_MS = 100_000_000

/** The largest delay a timer can take; a longer one would fire at once */
const MAX_TIMER_DELAY_MS = 2147483647

/**
 * Cap on MCP tool descriptions and server instructions sent to the model.
 * OpenAPI-generated MCP servers have been observed dumping 15-60KB of endpoint
 * docs into tool.description; this caps the p95 tail without losing the intent.
 */
const MAX_MCP_DESCRIPTION_LENGTH = 2048

// The most tools/list pages that are followed
const MAX_TOOLS_LIST_PAGES = 100

/**
 * Gets the timeout for MCP tool calls in milliseconds.
 * Uses MCP_TOOL_TIMEOUT environment variable if set, otherwise defaults to ~27.8 hours.
 */
function getMcpToolTimeoutMs(): number {
  const parsed = parseInt(process.env.MCP_TOOL_TIMEOUT || '', 10)
  return parsed > 0
    ? Math.min(parsed, MAX_TIMER_DELAY_MS)
    : DEFAULT_MCP_TOOL_TIMEOUT_MS
}

import { isClaudeInChromeMCPServer } from '../../utils/claudeInChrome/common.js'

// Lazy: toolRendering.tsx pulls React/ink; only needed when Claude-in-Chrome MCP server is connected
/* eslint-disable @typescript-eslint/no-require-imports */
const claudeInChromeToolRendering =
  (): typeof import('../../utils/claudeInChrome/toolRendering.js') =>
    require('../../utils/claudeInChrome/toolRendering.js')
// Lazy: wrapper.tsx → hostAdapter.ts → executor.ts pulls both native modules
// (@ant/computer-use-input + @ant/computer-use-swift). Runtime-gated by
// GrowthBook tengu_malort_pedway (see gates.ts).
const computerUseWrapper = feature('CHICAGO_MCP')
  ? (): typeof import('../../utils/computerUse/wrapper.js') =>
      require('../../utils/computerUse/wrapper.js')
  : undefined
// common.ts is a small leaf module (names/capabilities only); importing it
// statically keeps the reserved-name checks synchronous.
import { isComputerUseMCPServer } from '../../utils/computerUse/common.js'

import { dirname, join } from 'path'
import { getConfigFs } from '../../utils/configFs.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
/* eslint-enable @typescript-eslint/no-require-imports */
import { jsonParse, jsonStringify } from '../../utils/slowOperations.js'

const MCP_AUTH_CACHE_TTL_MS = 15 * 60 * 1000 // 15 min
const CLAUDEAI_MCP_AUTH_CACHE_TTL_MS = 4 * 60 * 60 * 1000 // 4 h

type McpAuthCacheData = Record<string, { timestamp: number; id?: string }>

function getMcpAuthCachePath(): string {
  return join(getClaudeConfigHomeDir(), 'mcp-needs-auth-cache.json')
}

// Memoized so N concurrent isMcpAuthCached() calls during batched connection
// share a single file read instead of N reads of the same file. Invalidated
// on write (setMcpAuthCacheEntry) and clear (clearMcpAuthCache). Not using
// lodash memoize because we need to null out the cache, not delete by key.
let authCachePromise: Promise<McpAuthCacheData> | null = null

function getMcpAuthCache(): Promise<McpAuthCacheData> {
  if (!authCachePromise) {
    authCachePromise = getConfigFs()
      .read(getMcpAuthCachePath())
      .then(data => jsonParse(data) as McpAuthCacheData)
      .catch(() => ({}))
  }
  return authCachePromise
}

async function isMcpAuthCached(
  serverId: string,
  config: ScopedMcpServerConfig,
): Promise<boolean> {
  const cache = await getMcpAuthCache()
  const entry = cache[serverId]
  if (!entry) {
    return false
  }
  // An entry recorded for another connector id does not apply to this one
  if (config.type === 'claudeai-proxy' && entry.id !== config.id) {
    return false
  }
  const ttlMs =
    config.type === 'claudeai-proxy'
      ? CLAUDEAI_MCP_AUTH_CACHE_TTL_MS
      : MCP_AUTH_CACHE_TTL_MS
  return Date.now() - entry.timestamp < ttlMs
}

// Serialize cache writes through a promise chain to prevent concurrent
// read-modify-write races when multiple servers return 401 in the same batch
let writeChain = Promise.resolve()

function setMcpAuthCacheEntry(serverId: string, id?: string): void {
  writeChain = writeChain
    .then(async () => {
      const cache = await getMcpAuthCache()
      cache[serverId] = { timestamp: Date.now(), ...(id && { id }) }
      const configFs = getConfigFs()
      const cachePath = getMcpAuthCachePath()
      await configFs.mkdir(dirname(cachePath))
      await configFs.write(cachePath, jsonStringify(cache))
      // Invalidate the read cache so subsequent reads see the new entry.
      // Safe because writeChain serializes writes: the next write's
      // getMcpAuthCache() call will re-read the file with this entry present.
      authCachePromise = null
    })
    .catch(() => {
      // Best-effort cache write
    })
}

function deleteMcpAuthCacheEntry(serverId: string): void {
  writeChain = writeChain
    .then(async () => {
      const cache = await getMcpAuthCache()
      if (!(serverId in cache)) return
      delete cache[serverId]
      await getConfigFs().write(getMcpAuthCachePath(), jsonStringify(cache))
      authCachePromise = null
    })
    .catch(() => {
      // Best-effort cache write
    })
}

export function clearMcpAuthCache(): void {
  authCachePromise = null
  void getConfigFs()
    .delete(getMcpAuthCachePath())
    .catch(() => {
      // Cache file may not exist
    })
}

/**
 * Spread-ready analytics field for the server's base URL. Calls
 * getLoggingSafeMcpBaseUrl once (not twice like the inline ternary it replaces).
 * Typed as AnalyticsMetadata since the URL is query-stripped and safe to log.
 */
function mcpBaseUrlAnalytics(serverRef: ScopedMcpServerConfig): {
  mcpServerBaseUrl?: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
} {
  const url = getLoggingSafeMcpBaseUrl(serverRef)
  return url
    ? {
        mcpServerBaseUrl:
          url as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }
    : {}
}

/**
 * OTel event for connection lifecycle changes. The server name and error
 * message are only included when tool detail logging is enabled. A plugin
 * server is identified by a hash; its plugin name is sent for Anthropic
 * controlled sources or with tool detail logging, else as third-party.
 */
function logMcpServerConnection(
  name: string,
  serverRef: ScopedMcpServerConfig,
  event: {
    status: 'connected' | 'failed' | 'disconnected'
    durationMs: number
    errorCode?: string
    error?: string
  },
): void {
  const logDetails = isToolDetailsLoggingEnabled()
  const plugin = serverRef.pluginSource
    ? parsePluginIdentifier(serverRef.pluginSource)
    : undefined
  const reportPluginName =
    plugin &&
    (isAnthropicControlledScope(
      getTelemetryPluginScope(plugin.name, plugin.marketplace, null),
    ) ||
      logDetails)
  void logOTelEvent('mcp_server_connection', {
    status: event.status,
    transport_type: serverRef.type ?? 'stdio',
    server_scope: serverRef.scope,
    duration_ms: String(Math.round(event.durationMs)),
    is_plugin: plugin !== undefined,
    ...(plugin && {
      plugin_id_hash: hashPluginId(plugin.name, plugin.marketplace),
      'plugin.name': reportPluginName ? plugin.name : THIRD_PARTY_NAME,
    }),
    ...(event.errorCode && { error_code: event.errorCode }),
    ...(logDetails && {
      server_name: name,
      ...(event.error && { error: event.error }),
    }),
  })
}

/**
 * Shared handler for sse/http/claudeai-proxy auth failures during connect:
 * emits tengu_mcp_server_needs_auth, caches the needs-auth entry, and returns
 * the needs-auth connection result.
 */
function handleRemoteAuthFailure(
  name: string,
  serverRef: ScopedMcpServerConfig,
  transportType: 'sse' | 'http' | 'claudeai-proxy',
): MCPServerConnection {
  logEvent('tengu_mcp_server_needs_auth', {
    transportType:
      transportType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...mcpBaseUrlAnalytics(serverRef),
  })
  const label: Record<typeof transportType, string> = {
    sse: 'SSE',
    http: 'HTTP',
    'claudeai-proxy': 'claude.ai proxy',
  }
  logMCPDebug(
    name,
    `Authentication required for ${label[transportType]} server`,
  )
  setMcpAuthCacheEntry(
    name,
    serverRef.type === 'claudeai-proxy' ? serverRef.id : undefined,
  )
  logFeatureSad('mcp_connect', 'mcp_connect_needs_auth')
  return { name, type: 'needs-auth', config: serverRef }
}

/**
 * Fetch wrapper for servers on the session ingress proxy: a request without
 * an Authorization header gets the session token current at that moment.
 */
function wrapFetchWithSessionIngressAuth(innerFetch: FetchLike): FetchLike {
  return async (url, init) => {
    const headers = new Headers(init?.headers)
    if (!headers.has('Authorization')) {
      const token = getSessionIngressAuthToken()
      if (token) headers.set('Authorization', `Bearer ${token}`)
    }
    return innerFetch(url, { ...init, headers })
  }
}

/**
 * Fetch wrapper for claude.ai proxy connections. Attaches the OAuth bearer
 * token and retries once on 401 via handleOAuth401Error (force-refresh).
 *
 * The Anthropic API path has this retry (withRetry.ts, grove.ts) to handle
 * memoize-cache staleness and clock drift. Without the same here, a single
 * stale token mass-401s every claude.ai connector and sticks them all in the
 * 15-min needs-auth cache.
 */
export function createClaudeAiProxyFetch(innerFetch: FetchLike): FetchLike {
  return async (url, init) => {
    const doRequest = async () => {
      await checkAndRefreshOAuthTokenIfNeeded()
      const currentTokens = getClaudeAIOAuthTokens()
      if (!currentTokens) {
        throw new Error('No claude.ai OAuth token available')
      }
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      const headers = new Headers(init?.headers)
      headers.set('Authorization', `Bearer ${currentTokens.accessToken}`)
      const response = await innerFetch(url, { ...init, headers })
      // Return the exact token that was sent. Reading getClaudeAIOAuthTokens()
      // again after the request is wrong under concurrent 401s: another
      // connector's handleOAuth401Error clears the memoize cache, so we'd read
      // the NEW token from keychain, pass it to handleOAuth401Error, which
      // finds same-as-keychain → returns false → skips retry. Same pattern as
      // bridgeApi.ts withOAuthRetry (token passed as fn param).
      return { response, sentToken: currentTokens.accessToken }
    }

    // An error response sent as an event stream gets its first data line as
    // the body
    async function unwrapSseErrorBody(response: Response): Promise<Response> {
      if (
        response.status >= 400 &&
        response.headers.get('content-type')?.includes('text/event-stream')
      ) {
        const body = await response.text()
        const data = body.split('\n').find(line => line.startsWith('data: '))
        return new Response(data ? data.slice(6) : body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
      }
      return response
    }

    const { response, sentToken } = await doRequest()
    if (response.status !== 401) {
      return unwrapSseErrorBody(response)
    }
    // A 401 carrying an error code is returned as is, without a refresh
    const proxyErrorCode =
      response.headers.get('X-Mcp-Error-Code') ?? undefined
    if (proxyErrorCode) {
      logEvent('tengu_mcp_claudeai_proxy_401', {
        tokenChanged:
          false as unknown as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        proxyErrorCode:
          proxyErrorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return response
    }
    // handleOAuth401Error returns true only if the token actually changed
    // (keychain had a newer one, or force-refresh succeeded). Gate retry on
    // that — otherwise we double round-trip time for every connector whose
    // downstream service genuinely needs auth (the common case: 30+ servers
    // with "MCP server requires authentication but no OAuth token configured").
    const tokenChanged = await handleOAuth401Error(sentToken).catch(() => false)
    logEvent('tengu_mcp_claudeai_proxy_401', {
      tokenChanged:
        tokenChanged as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    if (!tokenChanged) {
      // ELOCKED contention: another connector may have won the lockfile and refreshed — check if token changed underneath us
      const now = getClaudeAIOAuthTokens()?.accessToken
      if (!now || now === sentToken) {
        return response
      }
    }
    try {
      return unwrapSseErrorBody((await doRequest()).response)
    } catch {
      // Retry itself failed (network error). Return the original 401 so the
      // outer handler can classify it.
      return response
    }
  }
}

const IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
])

// Whether a MIME type is an image the API accepts as an image block
function isSupportedImageMimeType(mimeType: string | undefined): boolean {
  if (!mimeType) return false
  const essence = textBefore(mimeType, ';').trim().toLowerCase()
  return IMAGE_MIME_TYPES.has(essence === 'image/jpg' ? 'image/jpeg' : essence)
}

/**
 * Default timeout for individual MCP requests (auth, tool calls, etc.)
 */
const MCP_REQUEST_TIMEOUT_MS = 60000

/**
 * MCP Streamable HTTP spec requires clients to advertise acceptance of both
 * JSON and SSE on every POST. Servers that enforce this strictly reject
 * requests without it (HTTP 406).
 * https://modelcontextprotocol.io/specification/2025-03-26/basic/transports#sending-messages-to-the-server
 */
const MCP_STREAMABLE_HTTP_ACCEPT = 'application/json, text/event-stream'

/**
 * The timeout for one request of a remote MCP transport: MCP_TOOL_TIMEOUT
 * raises it above the default (it never lowers it)
 */
function getMcpRequestTimeoutMs(): number {
  const parsed = parseInt(process.env.MCP_TOOL_TIMEOUT || '', 10)
  return parsed > 0
    ? Math.min(Math.max(parsed, MCP_REQUEST_TIMEOUT_MS), MAX_TIMER_DELAY_MS)
    : MCP_REQUEST_TIMEOUT_MS
}

/**
 * Wraps a fetch function to apply a fresh timeout signal to each request.
 * This avoids the bug where a single AbortSignal.timeout() created at connection
 * time becomes stale after 60 seconds, causing all subsequent requests to fail
 * immediately with "The operation timed out." Uses a 60-second timeout, which
 * MCP_TOOL_TIMEOUT can raise.
 *
 * Also ensures the Accept header required by the MCP Streamable HTTP spec is
 * present on POSTs. The MCP SDK sets this inside StreamableHTTPClientTransport.send(),
 * but it is attached to a Headers instance that passes through an object spread here,
 * and some runtimes/agents have been observed dropping it before it reaches the wire.
 * See https://github.com/anthropics/claude-agent-sdk-typescript/issues/202.
 * Normalizing here (the last wrapper before fetch()) guarantees it is sent.
 *
 * GET requests are excluded from the timeout since, for MCP transports, they are
 * long-lived SSE streams meant to stay open indefinitely. (Auth-related GETs use
 * a separate fetch wrapper with its own timeout in auth.ts.)
 *
 * The other requests also carry the current span's traceparent, unless the
 * caller set one.
 *
 * @param baseFetch - The fetch function to wrap
 */
export function wrapFetchWithTimeout(baseFetch: FetchLike): FetchLike {
  return async (url: string | URL, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase()

    // Skip timeout for GET requests - in MCP transports, these are long-lived SSE streams.
    // (OAuth discovery GETs in auth.ts use a separate createAuthFetch() with its own timeout.)
    if (method === 'GET') {
      return baseFetch(url, init)
    }

    // Normalize headers and guarantee the Streamable-HTTP Accept value. new Headers()
    // accepts HeadersInit | undefined and copies from plain objects, tuple arrays,
    // and existing Headers instances — so whatever shape the SDK handed us, the
    // Accept value survives the spread below as an own property of a concrete object.
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    const headers = new Headers(init?.headers)
    if (!headers.has('accept')) {
      headers.set('accept', MCP_STREAMABLE_HTTP_ACCEPT)
    }

    // Carry the current span unless the caller already set one
    const traceparent = getTraceparent()
    if (traceparent && !headers.has('traceparent')) {
      headers.set('traceparent', traceparent)
    }

    // Use setTimeout instead of AbortSignal.timeout() so we can clearTimeout on
    // completion. AbortSignal.timeout's internal timer is only released when the
    // signal is GC'd, which in Bun is lazy — ~2.4KB of native memory per request
    // lingers for the full 60s even when the request completes in milliseconds.
    const controller = new AbortController()
    const timer = setTimeout(
      c =>
        c.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      getMcpRequestTimeoutMs(),
      controller,
    )
    timer.unref?.()

    const parentSignal = init?.signal
    if (parentSignal?.aborted) {
      controller.abort(parentSignal.reason)
    } else {
      parentSignal?.addEventListener(
        'abort',
        () => controller.abort(parentSignal.reason),
        { once: true },
      )
    }

    try {
      return await baseFetch(url, {
        ...init,
        headers,
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
  }
}

export function getMcpServerConnectionBatchSize(): number {
  const parsed = parseInt(process.env.MCP_SERVER_CONNECTION_BATCH_SIZE || '', 10)
  return parsed > 0 ? parsed : 3
}

export function getRemoteMcpServerConnectionBatchSize(): number {
  const parsed = parseInt(process.env.MCP_REMOTE_SERVER_CONNECTION_BATCH_SIZE || '', 10)
  return parsed > 0 ? parsed : 20
}

export function isLocalMcpServer(config: ScopedMcpServerConfig): boolean {
  return !config.type || config.type === 'stdio' || config.type === 'sdk'
}

// For the IDE MCP servers, we only include specific tools
const ALLOWED_IDE_TOOLS = ['mcp__ide__executeCode', 'mcp__ide__getDiagnostics']
function isIncludedMcpTool(tool: Tool): boolean {
  return (
    !tool.name.startsWith('mcp__ide__') || ALLOWED_IDE_TOOLS.includes(tool.name)
  )
}

/**
 * Generates the cache key for a server connection
 * @param name Server name
 * @param serverRef Server configuration
 * @returns Cache key string
 */
export function getServerCacheKey(
  name: string,
  serverRef: ScopedMcpServerConfig,
): string {
  return `${name}-${jsonStringify(serverRef)}`
}

/**
 * TODO (ollie): The memoization here increases complexity by a lot, and im not sure it really improves performance
 * Attempts to connect to a single MCP server
 * @param name Server name
 * @param serverRef Scoped server configuration
 * @returns A wrapped client (either connected or failed)
 */
export const connectToServer = memoize(
  async (
    name: string,
    serverRef: ScopedMcpServerConfig,
    serverStats?: {
      totalServers: number
      stdioCount: number
      sseCount: number
      httpCount: number
      sseIdeCount: number
      wsIdeCount: number
    },
  ): Promise<MCPServerConnection> => {
    const connectStartTime = Date.now()
    {
      // A config the loader marked broken, or one whose url does not parse,
      // fails without a transport
      let configError = serverRef.configError
      if (!configError && 'url' in serverRef) {
        try {
          new URL(serverRef.url)
        } catch {
          configError = `'url' is not a valid URL: ${jsonStringify(serverRef.url)}. Update the server's config and reconnect.`
        }
      }
      if (configError) {
        logEvent('tengu_mcp_server_config_invalid', {
          transportType: (serverRef.type ??
            'stdio') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          field:
            'url' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          source: (serverRef.configError
            ? 'loader'
            : 'connect') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        logMCPDebug(name, configError)
        logMCPError(name, configError)
        return {
          name,
          type: 'failed' as const,
          config: serverRef,
          error: configError,
          errorCode: 'INVALID_CONFIG',
        }
      }
    }
    let inProcessServer:
      | { connect(t: Transport): Promise<void>; close(): Promise<void> }
      | undefined
    try {
      let transport

      // Only servers on a CCR proxy URL of the session ingress origin get the
      // session ingress JWT (isSessionIngressProxyUrl)
      const usesSessionIngressAuth =
        'url' in serverRef && isSessionIngressProxyUrl(serverRef.url)

      if (serverRef.type === 'sse') {
        // Create an auth provider for this server
        const authProvider = new ClaudeAuthProvider(name, serverRef)

        // Get combined headers (static + dynamic)
        const combinedHeaders = await getMcpServerHeaders(name, serverRef)

        // Use the auth provider with SSEClientTransport
        const transportOptions: SSEClientTransportOptions = {
          authProvider,
          // Use fresh timeout per request to avoid stale AbortSignal bug.
          // Step-up detection wraps innermost so the 403 is seen before the
          // SDK's handler calls auth() → tokens().
          fetch: wrapFetchWithTimeout(
            wrapFetchWithStepUpDetection(
              wrapFetchWithBodyLimit(createFetchWithInit()),
              authProvider,
            ),
          ),
          requestInit: {
            headers: {
              'User-Agent': getMCPUserAgent(),
              'Accept-Encoding': 'identity',
              ...combinedHeaders,
            },
          },
        }

        // IMPORTANT: Always set eventSourceInit with a fetch that does NOT use the
        // timeout wrapper. The EventSource connection is long-lived (stays open indefinitely
        // to receive server-sent events), so applying a 60-second timeout would kill it.
        // The timeout is only meant for individual API requests (POST, auth refresh), not
        // the persistent SSE stream.
        transportOptions.eventSourceInit = {
          fetch: wrapFetchWithBodyLimit(
            async (url: string | URL, init?: RequestInit) => {
              // Get auth headers from the auth provider
              const authHeaders: Record<string, string> = {}
              const tokens = await authProvider.tokens()
              if (tokens) {
                authHeaders.Authorization = `Bearer ${tokens.access_token}`
              }

              const proxyOptions = getProxyFetchOptions({ url: String(url) })
              // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
              return fetch(url, {
                ...init,
                ...proxyOptions,
                headers: {
                  'User-Agent': getMCPUserAgent(),
                  'Accept-Encoding': 'identity',
                  ...authHeaders,
                  ...init?.headers,
                  ...combinedHeaders,
                  Accept: 'text/event-stream',
                },
              })
            },
          ),
        }

        transport = new SSEClientTransport(
          new URL(serverRef.url),
          transportOptions,
        )
        logMCPDebug(name, `SSE transport initialized, awaiting connection`)
      } else if (serverRef.type === 'sse-ide') {
        logMCPDebug(name, `Setting up SSE-IDE transport to ${serverRef.url}`)
        // IDE servers don't need authentication
        // TODO: Use the auth token provided in the lockfile
        const transportOptions: SSEClientTransportOptions = {
          fetch: wrapFetchWithBodyLimit(globalThis.fetch),
          requestInit: {
            headers: {
              'User-Agent': getMCPUserAgent(),
              'Accept-Encoding': 'identity',
            },
          },
        }

        transport = new SSEClientTransport(
          new URL(serverRef.url),
          transportOptions,
        )
      } else if (serverRef.type === 'ws-ide') {
        const tlsOptions = getWebSocketTLSOptions()
        const wsHeaders = {
          'User-Agent': getMCPUserAgent(),
          ...(serverRef.authToken && {
            'X-Claude-Code-Ide-Authorization': serverRef.authToken,
          }),
        }

        // Bun's WebSocket supports headers/proxy/tls options but the DOM typings don't
        // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
        const wsClient = new globalThis.WebSocket(serverRef.url, {
          protocols: ['mcp'],
          headers: wsHeaders,
          proxy: getWebSocketProxyUrl(serverRef.url),
          tls: tlsOptions || undefined,
        } as unknown as string[])
        transport = new WebSocketTransport(wsClient)
      } else if (serverRef.type === 'ws') {
        logMCPDebug(
          name,
          `Initializing WebSocket transport to ${serverRef.url}`,
        )

        const combinedHeaders = await getMcpServerHeaders(name, serverRef)

        const tlsOptions = getWebSocketTLSOptions()
        const sessionIngressToken = usesSessionIngressAuth
          ? getSessionIngressAuthToken()
          : null
        const wsHeaders = {
          'User-Agent': getMCPUserAgent(),
          ...(sessionIngressToken && {
            Authorization: `Bearer ${sessionIngressToken}`,
          }),
          ...combinedHeaders,
        }

        // Redact sensitive headers before logging
        const wsHeadersForLogging = mapValues(wsHeaders, (value, key) =>
          key.toLowerCase().endsWith('authorization') ? '[REDACTED]' : value,
        )

        logMCPDebug(
          name,
          `WebSocket transport options: ${jsonStringify({
            url: serverRef.url,
            headers: wsHeadersForLogging,
            hasSessionAuth: !!sessionIngressToken,
          })}`,
        )

        // Bun's WebSocket supports headers/proxy/tls options but the DOM typings don't
        // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
        const wsClient = new globalThis.WebSocket(serverRef.url, {
          protocols: ['mcp'],
          headers: wsHeaders,
          proxy: getWebSocketProxyUrl(serverRef.url),
          tls: tlsOptions || undefined,
        } as unknown as string[])
        transport = new WebSocketTransport(wsClient)
      } else if (serverRef.type === 'http') {
        logMCPDebug(name, `Initializing HTTP transport to ${serverRef.url}`)
        logMCPDebug(
          name,
          `Node version: ${process.version}, Platform: ${process.platform}`,
        )
        logMCPDebug(
          name,
          `Environment: ${jsonStringify({
            NODE_OPTIONS: process.env.NODE_OPTIONS || 'not set',
            UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || 'default',
            HTTP_PROXY: stripUrlSecrets(process.env.HTTP_PROXY || 'not set'),
            HTTPS_PROXY: stripUrlSecrets(process.env.HTTPS_PROXY || 'not set'),
            NO_PROXY: process.env.NO_PROXY || 'not set',
          })}`,
        )

        // Create an auth provider for this server
        const authProvider = new ClaudeAuthProvider(name, serverRef)

        // Get combined headers (static + dynamic)
        const combinedHeaders = await getMcpServerHeaders(name, serverRef)

        // Use the auth provider with StreamableHTTPClientTransport
        const proxyOptions = getProxyFetchOptions({ url: serverRef.url })

        // Use fresh timeout per request to avoid stale AbortSignal bug.
        // Step-up detection wraps innermost so the 403 is seen before the
        // SDK's handler calls auth() → tokens().
        let fetchFn = wrapFetchWithTimeout(
          wrapFetchWithStepUpDetection(
            wrapFetchWithBodyLimit(createFetchWithInit()),
            authProvider,
          ),
        )
        // Requests the SDK leaves without an Authorization header (no OAuth
        // token from the authProvider) get the session ingress JWT
        if (usesSessionIngressAuth) {
          fetchFn = wrapFetchWithSessionIngressAuth(fetchFn)
        }

        const transportOptions: StreamableHTTPClientTransportOptions = {
          authProvider,
          fetch: fetchFn,
          requestInit: {
            ...proxyOptions,
            headers: {
              'User-Agent': getMCPUserAgent(),
              'Accept-Encoding': 'identity',
              ...combinedHeaders,
            },
          },
        }

        // Redact sensitive headers before logging
        const headersForLogging = transportOptions.requestInit?.headers
          ? mapValues(
              transportOptions.requestInit.headers as Record<string, string>,
              (value, key) =>
                key.toLowerCase().endsWith('authorization')
                  ? '[REDACTED]'
                  : value,
            )
          : undefined

        logMCPDebug(
          name,
          `HTTP transport options: ${jsonStringify({
            url: serverRef.url,
            headers: headersForLogging,
            hasAuthProvider: !!authProvider,
            timeoutMs: getMcpRequestTimeoutMs(),
          })}`,
        )

        transport = new StreamableHTTPClientTransport(
          new URL(serverRef.url),
          transportOptions,
        )
        logMCPDebug(name, `HTTP transport created successfully`)
      } else if (serverRef.type === 'sdk') {
        throw new Error('SDK servers should be handled in print.ts')
      } else if (serverRef.type === 'claudeai-proxy') {
        if (!isFirstPartyProvider()) {
          throw new Error(
            'claude.ai MCP proxy is not available on third-party providers',
          )
        }
        logMCPDebug(
          name,
          `Initializing claude.ai proxy transport for server ${serverRef.id}`,
        )

        const tokens = getClaudeAIOAuthTokens()
        if (!tokens) {
          throw new Error('No claude.ai OAuth token found')
        }

        const oauthConfig = getOauthConfig()
        const proxyUrl = `${oauthConfig.MCP_PROXY_URL}${oauthConfig.MCP_PROXY_PATH.replace('{server_id}', serverRef.id)}`

        logMCPDebug(name, `Using claude.ai proxy at ${proxyUrl}`)

        // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
        const fetchWithAuth = createClaudeAiProxyFetch(
          wrapFetchWithBodyLimit(globalThis.fetch),
        )

        const proxyOptions = getProxyFetchOptions({ url: proxyUrl })
        const transportOptions: StreamableHTTPClientTransportOptions = {
          // Wrap fetchWithAuth with fresh timeout per request
          fetch: wrapFetchWithTimeout(fetchWithAuth),
          requestInit: {
            ...proxyOptions,
            headers: {
              'User-Agent': getMCPUserAgent(),
              'Accept-Encoding': 'identity',
              'X-Mcp-Client-Session-Id': getSessionId(),
            },
          },
        }

        transport = new StreamableHTTPClientTransport(
          new URL(proxyUrl),
          transportOptions,
        )
        logMCPDebug(name, `claude.ai proxy transport created successfully`)
      } else if (
        (serverRef.type === 'stdio' || !serverRef.type) &&
        isClaudeInChromeMCPServer(name)
      ) {
        // Run the Chrome MCP server in-process to avoid spawning a ~325 MB subprocess
        const { createChromeContext } = await import(
          '../../utils/claudeInChrome/mcpServer.js'
        )
        const { createClaudeForChromeMcpServer } = await import(
          '@ant/claude-for-chrome-mcp'
        )
        const { createLinkedTransportPair } = await import(
          './InProcessTransport.js'
        )
        const context = createChromeContext(serverRef.env)
        inProcessServer = createClaudeForChromeMcpServer(context)
        const [clientTransport, serverTransport] = createLinkedTransportPair()
        await inProcessServer.connect(serverTransport)
        transport = clientTransport
        logMCPDebug(name, `In-process Chrome MCP server started`)
      } else if (
        feature('CHICAGO_MCP') &&
        (serverRef.type === 'stdio' || !serverRef.type) &&
        isComputerUseMCPServer(name)
      ) {
        // Run the Computer Use MCP server in-process — same rationale as
        // Chrome above. The package's CallTool handler is a stub; real
        // dispatch goes through wrapper.tsx's .call() override.
        const { createComputerUseMcpServerForCli } = await import(
          '../../utils/computerUse/mcpServer.js'
        )
        const { createLinkedTransportPair } = await import(
          './InProcessTransport.js'
        )
        inProcessServer = await createComputerUseMcpServerForCli()
        const [clientTransport, serverTransport] = createLinkedTransportPair()
        await inProcessServer.connect(serverTransport)
        transport = clientTransport
        logMCPDebug(name, `In-process Computer Use MCP server started`)
      } else if (serverRef.type === 'stdio' || !serverRef.type) {
        const finalCommand =
          process.env.CLAUDE_CODE_SHELL_PREFIX || serverRef.command
        // The prefix receives the whole command line as one argument, each
        // word shell-quoted
        const finalArgs = process.env.CLAUDE_CODE_SHELL_PREFIX
          ? [quote([serverRef.command, ...serverRef.args])]
          : serverRef.args
        const baseEnv = shouldUseMcpAllowlistEnv()
          ? { ...getDefaultEnvironment(), ...egressGatewayEnv() }
          : subprocessEnv()
        transport = new BoundedStdioClientTransport({
          command: finalCommand,
          args: finalArgs,
          env: {
            ...baseEnv,
            CLAUDE_PROJECT_DIR: getProjectRoot(),
            ...serverRef.env,
          } as Record<string, string>,
          stderr: 'pipe', // prevents error output from the MCP server from printing to the UI
        })
      } else {
        throw new Error(`Unsupported server type: ${serverRef.type}`)
      }

      // Set up stderr logging for stdio transport before connecting in case there are any stderr
      // outputs emitted during the connection start (this can be useful for debugging failed connections).
      // Store handler reference for cleanup to prevent memory leaks
      let stderrHandler: ((data: Buffer) => void) | undefined
      let stderrOutput = ''
      if (serverRef.type === 'stdio' || !serverRef.type) {
        const stdioTransport = transport as StdioClientTransport
        if (stdioTransport.stderr) {
          stderrHandler = (data: Buffer) => {
            // Cap stderr accumulation to prevent unbounded memory growth
            if (stderrOutput.length < 64 * 1024 * 1024) {
              try {
                stderrOutput += data.toString()
              } catch {
                // Ignore errors from exceeding max string length
              }
            }
          }
          stdioTransport.stderr.on('data', stderrHandler)
        }
      }

      const client = new Client(
        {
          name: 'claude-code',
          title: 'Claude Code',
          version: MACRO.VERSION ?? 'unknown',
          description: "Anthropic's agentic coding tool",
          websiteUrl: PRODUCT_URL,
        },
        {
          capabilities: {
            roots: {},
            // Empty object declares the capability. Sending {form:{},url:{}}
            // breaks Java MCP SDK servers (Spring AI) whose Elicitation class
            // has zero fields and fails on unknown properties.
            elicitation: {},
            // Task-augmented elicitation, only with MCP tasks enabled
            ...(isMcpTasksEnabled() && {
              tasks: { requests: { elicitation: { create: {} } } },
            }),
          },
        },
      )

      // Add debug logging for client events if available
      if (serverRef.type === 'http') {
        logMCPDebug(name, `Client created, setting up request handler`)
      }

      client.setRequestHandler(ListRootsRequestSchema, async () => {
        logMCPDebug(name, `Received ListRoots request from server`)
        return {
          roots: [
            {
              uri: `file://${getOriginalCwd()}`,
            },
          ],
        }
      })

      // Add a timeout to connection attempts to prevent tests from hanging indefinitely
      logMCPDebug(
        name,
        `Starting connection with timeout of ${getConnectionTimeoutMs()}ms`,
      )

      // For HTTP transport, try a basic connectivity test first
      if (serverRef.type === 'http') {
        logMCPDebug(name, `Testing basic HTTP connectivity to ${serverRef.url}`)
        try {
          const testUrl = new URL(serverRef.url)
          logMCPDebug(
            name,
            `Parsed URL: host=${testUrl.hostname}, port=${testUrl.port || 'default'}, protocol=${testUrl.protocol}`,
          )

          // Log DNS resolution attempt
          if (
            testUrl.hostname === '127.0.0.1' ||
            testUrl.hostname === 'localhost'
          ) {
            logMCPDebug(name, `Using loopback address: ${testUrl.hostname}`)
          }
        } catch (urlError) {
          logMCPDebug(name, `Failed to parse URL: ${urlError}`)
        }
      }

      const connectPromise = client.connect(transport)
      const timeoutPromise = new Promise<never>((_, reject) => {
        const timeoutId = setTimeout(() => {
          const elapsed = Date.now() - connectStartTime
          logMCPDebug(
            name,
            `Connection timeout triggered after ${elapsed}ms (limit: ${getConnectionTimeoutMs()}ms)`,
          )
          if (inProcessServer) {
            inProcessServer.close().catch(() => {})
          }
          transport.close().catch(() => {})
          reject(
            new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
              `MCP server "${name}" connection timed out after ${getConnectionTimeoutMs()}ms`,
              'MCP connection timeout',
            ),
          )
        }, getConnectionTimeoutMs())

        // Clean up timeout if connect resolves or rejects
        connectPromise.then(
          () => {
            clearTimeout(timeoutId)
          },
          _error => {
            clearTimeout(timeoutId)
          },
        )
      })

      try {
        await Promise.race([connectPromise, timeoutPromise])
        if (stderrOutput) {
          logMCPError(name, `Server stderr: ${stderrOutput}`)
          stderrOutput = '' // Release accumulated string to prevent memory growth
        }
        const elapsed = Date.now() - connectStartTime
        logMCPDebug(
          name,
          `Successfully connected (transport: ${serverRef.type || 'stdio'}) in ${elapsed}ms`,
        )
        if (
          (serverRef.type === 'stdio' || !serverRef.type) &&
          transport instanceof BoundedStdioClientTransport &&
          transport.pid
        ) {
          trackChildProcess('mcp_stdio', transport.pid)
        }
      } catch (error) {
        const elapsed = Date.now() - connectStartTime
        // The transport closed itself on stdout overflow: report that instead
        // of the connection error it led to
        if (
          transport instanceof BoundedStdioClientTransport &&
          transport.overflowError
        ) {
          logMCPError(name, transport.overflowError.message)
          if (stderrOutput) {
            logMCPError(name, `Server stderr: ${stderrOutput}`)
          }
          throw transport.overflowError
        }
        // SSE-specific error logging
        if (serverRef.type === 'sse' && error instanceof Error) {
          logMCPDebug(
            name,
            `SSE Connection failed after ${elapsed}ms: ${jsonStringify({
              url: serverRef.url,
              error: error.message,
              errorType: error.constructor.name,
              stack: error.stack,
            })}`,
          )
          logMCPError(name, error)

          const status = (error as Error & { code?: unknown }).code
          if (
            error instanceof UnauthorizedError ||
            status === 401 ||
            status === 403
          ) {
            return handleRemoteAuthFailure(name, serverRef, 'sse')
          }
        } else if (serverRef.type === 'http' && error instanceof Error) {
          const errorObj = error as Error & {
            cause?: unknown
            code?: string
            errno?: string | number
            syscall?: string
          }
          logMCPDebug(
            name,
            `HTTP Connection failed after ${elapsed}ms: ${error.message} (code: ${errorObj.code || 'none'}, errno: ${errorObj.errno || 'none'})`,
          )
          logMCPError(name, error)

          const status = (error as Error & { code?: unknown }).code
          if (
            error instanceof UnauthorizedError ||
            status === 401 ||
            status === 403
          ) {
            return handleRemoteAuthFailure(name, serverRef, 'http')
          }
        } else if (
          serverRef.type === 'claudeai-proxy' &&
          error instanceof Error
        ) {
          logMCPDebug(
            name,
            `claude.ai proxy connection failed after ${elapsed}ms: ${error.message}`,
          )
          logMCPError(name, error)

          // StreamableHTTPError has a `code` property with the HTTP status
          const errorCode = (error as Error & { code?: number }).code
          if (errorCode === 401 || errorCode === 403) {
            return handleRemoteAuthFailure(name, serverRef, 'claudeai-proxy')
          }
        } else if (
          serverRef.type === 'sse-ide' ||
          serverRef.type === 'ws-ide'
        ) {
          logEvent('tengu_mcp_ide_server_connection_failed', {
            connectionDurationMs: elapsed,
          })
        }
        if (inProcessServer) {
          inProcessServer.close().catch(() => {})
        }
        transport.close().catch(() => {})
        if (stderrOutput) {
          logMCPError(name, `Server stderr: ${stderrOutput}`)
        }
        throw error
      }

      const capabilities = client.getServerCapabilities()
      const serverVersion = client.getServerVersion()
      const rawInstructions = client.getInstructions()
      let instructions = rawInstructions
      if (
        rawInstructions &&
        rawInstructions.length > MAX_MCP_DESCRIPTION_LENGTH
      ) {
        instructions =
          rawInstructions.slice(0, MAX_MCP_DESCRIPTION_LENGTH) + '… [truncated]'
        logMCPDebug(
          name,
          `Server instructions truncated from ${rawInstructions.length} to ${MAX_MCP_DESCRIPTION_LENGTH} chars`,
        )
      }

      // Log successful connection details
      logMCPDebug(
        name,
        `Connection established with capabilities: ${jsonStringify({
          hasTools: !!capabilities?.tools,
          hasPrompts: !!capabilities?.prompts,
          hasResources: !!capabilities?.resources,
          hasResourceSubscribe: !!capabilities?.resources?.subscribe,
          serverVersion: serverVersion || 'unknown',
        })}`,
      )
      logForDebugging(
        `[MCP] Server "${name}" connected with subscribe=${!!capabilities?.resources?.subscribe}`,
      )

      // Register default elicitation handler that returns cancel during the
      // window before registerElicitationHandler overwrites it in
      // onConnectionAttempt (useManageMCPConnections).
      client.setRequestHandler(ElicitRequestSchema, async request => {
        logMCPDebug(
          name,
          `Elicitation request received during initialization: ${jsonStringify(request)}`,
        )
        return { action: 'cancel' as const }
      })

      if (serverRef.type === 'sse-ide' || serverRef.type === 'ws-ide') {
        const ideConnectionDurationMs = Date.now() - connectStartTime
        logEvent('tengu_mcp_ide_server_connection_succeeded', {
          connectionDurationMs: ideConnectionDurationMs,
          serverVersion:
            serverVersion as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        void maybeNotifyIDEConnected(client).catch(error => {
          logMCPError(
            name,
            `Failed to send ide_connected notification: ${error}`,
          )
        })
      }

      // Enhanced connection drop detection and logging for all transport types
      const connectionStartTime = Date.now()
      let hasErrorOccurred = false

      // Store original handlers
      const originalOnerror = client.onerror
      const originalOnclose = client.onclose

      // The SDK's transport calls onerror on connection failures but doesn't call onclose,
      // which CC uses to trigger reconnection. We bridge this gap by tracking consecutive
      // terminal errors and manually closing after MAX_ERRORS_BEFORE_RECONNECT failures.
      const MAX_ERRORS_BEFORE_RECONNECT = 3
      const transportErrorState = {
        consecutiveErrors: 0,
        activeCallWatchdogs: new Set<{ armedAt: number }>(),
      }
      // Start the countdown on every in-flight call that isn't already counting
      function armCallWatchdogs(): void {
        const now = Date.now()
        for (const watchdog of transportErrorState.activeCallWatchdogs) {
          if (watchdog.armedAt === 0) watchdog.armedAt = now
        }
      }

      // Guard against re-entry: close() aborts in-flight streams which may fire
      // onerror again before the close chain completes.
      let hasTriggeredClose = false

      // client.close() → transport.close() → transport.onclose → SDK's _onclose():
      // rejects all pending request handlers (so hung callTool() promises fail with
      // McpError -32000 "Connection closed") and then invokes our client.onclose
      // handler below (which clears the memo cache so the next call reconnects).
      // Calling client.onclose?.() directly would only clear the cache — pending
      // tool calls would stay hung.
      const closeTransportAndRejectPending = (reason: string) => {
        if (hasTriggeredClose) return
        hasTriggeredClose = true
        logMCPDebug(name, `Closing transport (${reason})`)
        void client.close().catch(e => {
          logMCPDebug(name, `Error during close: ${errorMessage(e)}`)
        })
      }

      // Enhanced error handler with detailed logging
      client.onerror = (error: Error) => {
        const transportType = serverRef.type || 'stdio'

        if (transportType === 'stdio' && error instanceof SyntaxError) {
          logMCPError(
            name,
            `Ignoring non-JSON line on stdout: ${error.message}`,
          )
          return
        }

        if (transportType === 'stdio' && error instanceof StdoutOverflowError) {
          logMCPError(name, error.message)
          hasErrorOccurred = true
          closeTransportAndRejectPending('stdout overflow')
          if (originalOnerror) {
            originalOnerror(error)
          }
          return
        }

        if (
          (transportType === 'sse' ||
            transportType === 'sse-ide' ||
            transportType === 'http' ||
            transportType === 'claudeai-proxy') &&
          error.message.includes(HTTP_BODY_OVERFLOW_MARKER)
        ) {
          logMCPError(name, error.message)
          hasErrorOccurred = true
          closeTransportAndRejectPending('http body overflow')
          if (originalOnerror) {
            originalOnerror(error)
          }
          return
        }

        if (
          (transportType === 'sse' ||
            transportType === 'http' ||
            transportType === 'claudeai-proxy') &&
          error instanceof SyntaxError
        ) {
          hasErrorOccurred = true
          armCallWatchdogs()
          closeTransportAndRejectPending(
            'malformed JSON-RPC message (response truncated)',
          )
          if (originalOnerror) {
            originalOnerror(error)
          }
          return
        }

        const uptime = Date.now() - connectionStartTime
        hasErrorOccurred = true

        // Log the connection drop with context
        logMCPDebug(
          name,
          `${transportType.toUpperCase()} connection dropped after ${Math.floor(uptime / 1000)}s uptime`,
        )

        // Log specific error details for debugging
        if (error.message) {
          if (error.message.includes('ECONNRESET')) {
            logMCPDebug(
              name,
              `Connection reset - server may have crashed or restarted`,
            )
          } else if (error.message.includes('ETIMEDOUT')) {
            logMCPDebug(
              name,
              `Connection timeout - network issue or server unresponsive`,
            )
          } else if (error.message.includes('ECONNREFUSED')) {
            logMCPDebug(name, `Connection refused - server may be down`)
          } else if (error.message.includes('EPIPE')) {
            logMCPDebug(
              name,
              `Broken pipe - server closed connection unexpectedly`,
            )
          } else if (error.message.includes('EHOSTUNREACH')) {
            logMCPDebug(name, `Host unreachable - network connectivity issue`)
          } else if (error.message.includes('ESRCH')) {
            logMCPDebug(
              name,
              `Process not found - stdio server process terminated`,
            )
          } else if (error.message.includes('spawn')) {
            logMCPDebug(
              name,
              `Failed to spawn process - check command and permissions`,
            )
          } else {
            logMCPDebug(name, `Connection error: ${error.message}`)
          }
        }

        // For HTTP transports, detect session expiry (404 + JSON-RPC -32001)
        // and close the transport so pending tool calls reject and the next
        // call reconnects with a fresh session ID.
        if (
          (transportType === 'http' || transportType === 'claudeai-proxy') &&
          isMcpSessionExpiredError(error)
        ) {
          logMCPDebug(
            name,
            `MCP session expired (server returned 404 with session-not-found), triggering reconnection`,
          )
          closeTransportAndRejectPending('session expired')
          if (originalOnerror) {
            originalOnerror(error)
          }
          return
        }

        // For remote transports (SSE/HTTP), track terminal connection errors
        // and trigger reconnection via close if we see repeated failures.
        if (
          transportType === 'sse' ||
          transportType === 'http' ||
          transportType === 'claudeai-proxy'
        ) {
          // The SDK's StreamableHTTP transport fires this after exhausting its
          // own SSE reconnect attempts (default maxRetries: 2). Only the GET
          // stream is gone: POSTs still work, so the transport stays up and the
          // watchdogs cover the calls in flight.
          if (error.message.includes('Maximum reconnection attempts')) {
            logMCPDebug(
              name,
              'SSE GET-stream reconnection exhausted; leaving transport up (POST still works)',
            )
            transportErrorState.consecutiveErrors = 0
            armCallWatchdogs()
            if (originalOnerror) {
              originalOnerror(error)
            }
            return
          }

          if (isTerminalConnectionError(error)) {
            transportErrorState.consecutiveErrors++
            armCallWatchdogs()
            logMCPDebug(
              name,
              `Terminal connection error ${transportErrorState.consecutiveErrors}/${MAX_ERRORS_BEFORE_RECONNECT}`,
            )

            if (
              transportErrorState.consecutiveErrors >=
              MAX_ERRORS_BEFORE_RECONNECT
            ) {
              transportErrorState.consecutiveErrors = 0
              closeTransportAndRejectPending('max consecutive terminal errors')
            }
          } else {
            // Non-terminal error (e.g., transient issue), reset counter
            transportErrorState.consecutiveErrors = 0
          }
        }

        // Call original handler
        if (originalOnerror) {
          originalOnerror(error)
        }
      }

      if (client.transport) {
        const originalOnmessage = client.transport.onmessage
        client.transport.onmessage = (message, extra) => {
          if (transportErrorState.consecutiveErrors !== 0) {
            transportErrorState.consecutiveErrors = 0
          }
          originalOnmessage?.(message, extra)
        }
      }

      // Enhanced close handler with connection drop context
      client.onclose = () => {
        const uptime = Date.now() - connectionStartTime
        const transportType = serverRef.type ?? 'unknown'

        logMCPDebug(
          name,
          `${transportType.toUpperCase()} connection closed after ${Math.floor(uptime / 1000)}s (${hasErrorOccurred ? 'with errors' : 'cleanly'})`,
        )
        logMcpServerConnection(name, serverRef, {
          status: 'disconnected',
          durationMs: uptime,
        })

        // Clear the memoization cache so next operation reconnects
        const key = getServerCacheKey(name, serverRef)

        // Also clear fetch caches (keyed by server name). Reconnection
        // creates a new connection object; without clearing, the next
        // fetch would return stale tools/resources from the old connection.
        fetchToolsForClient.cache.delete(name)
        fetchResourcesForClient.cache.delete(name)
        fetchResourceTemplatesForClient.cache.delete(name)
        fetchCommandsForClient.cache.delete(name)
        if (feature('MCP_SKILLS')) {
          fetchMcpSkillsForClient!.cache.delete(name)
        }

        connectToServer.cache.delete(key)
        logMCPDebug(name, `Cleared connection cache for reconnection`)

        if (originalOnclose) {
          originalOnclose()
        }
      }

      const cleanup = async () => {
        // In-process servers (e.g. Chrome MCP) don't have child processes or stderr
        if (inProcessServer) {
          try {
            await inProcessServer.close()
          } catch (error) {
            logMCPDebug(name, `Error closing in-process server: ${error}`)
          }
          try {
            await client.close()
          } catch (error) {
            logMCPDebug(name, `Error closing client: ${error}`)
          }
          return
        }

        // Remove stderr event listener to prevent memory leaks
        if (stderrHandler && (serverRef.type === 'stdio' || !serverRef.type)) {
          const stdioTransport = transport as StdioClientTransport
          stdioTransport.stderr?.off('data', stderrHandler)
        }

        // For stdio transports, explicitly terminate the child process with proper signals
        // NOTE: StdioClientTransport.close() only sends an abort signal, but many MCP servers
        // (especially Docker containers) need explicit SIGINT/SIGTERM signals to trigger graceful shutdown
        if (serverRef.type === 'stdio') {
          try {
            const stdioTransport = transport as StdioClientTransport
            const childPid = stdioTransport.pid

            if (childPid) {
              logMCPDebug(name, 'Sending SIGINT to MCP server process')

              // First try SIGINT (like Ctrl+C)
              try {
                process.kill(childPid, 'SIGINT')
              } catch (error) {
                logMCPDebug(name, `Error sending SIGINT: ${error}`)
                return
              }

              // Wait for graceful shutdown with rapid escalation (total 500ms to keep CLI responsive)
              await new Promise<void>(async resolve => {
                let resolved = false

                // Set up a timer to check if process still exists
                const checkInterval = setInterval(() => {
                  try {
                    // process.kill(pid, 0) checks if process exists without killing it
                    process.kill(childPid, 0)
                  } catch {
                    // Process no longer exists
                    if (!resolved) {
                      resolved = true
                      clearInterval(checkInterval)
                      clearTimeout(failsafeTimeout)
                      logMCPDebug(name, 'MCP server process exited cleanly')
                      resolve()
                    }
                  }
                }, 50)

                // Absolute failsafe: clear interval after 600ms no matter what
                const failsafeTimeout = setTimeout(() => {
                  if (!resolved) {
                    resolved = true
                    clearInterval(checkInterval)
                    logMCPDebug(
                      name,
                      'Cleanup timeout reached, stopping process monitoring',
                    )
                    resolve()
                  }
                }, 600)

                try {
                  // Wait 100ms for SIGINT to work (usually much faster)
                  await sleep(100)

                  if (!resolved) {
                    // Check if process still exists
                    try {
                      process.kill(childPid, 0)
                      // Process still exists, SIGINT failed, try SIGTERM
                      logMCPDebug(
                        name,
                        'SIGINT failed, sending SIGTERM to MCP server process',
                      )
                      try {
                        process.kill(childPid, 'SIGTERM')
                      } catch (termError) {
                        logMCPDebug(name, `Error sending SIGTERM: ${termError}`)
                        resolved = true
                        clearInterval(checkInterval)
                        clearTimeout(failsafeTimeout)
                        resolve()
                        return
                      }
                    } catch {
                      // Process already exited
                      resolved = true
                      clearInterval(checkInterval)
                      clearTimeout(failsafeTimeout)
                      resolve()
                      return
                    }

                    // Wait 400ms for SIGTERM to work (slower than SIGINT, often used for cleanup)
                    await sleep(400)

                    if (!resolved) {
                      // Check if process still exists
                      try {
                        process.kill(childPid, 0)
                        // Process still exists, SIGTERM failed, force kill with SIGKILL
                        logMCPDebug(
                          name,
                          'SIGTERM failed, sending SIGKILL to MCP server process',
                        )
                        try {
                          process.kill(childPid, 'SIGKILL')
                        } catch (killError) {
                          logMCPDebug(
                            name,
                            `Error sending SIGKILL: ${killError}`,
                          )
                        }
                      } catch {
                        // Process already exited
                        resolved = true
                        clearInterval(checkInterval)
                        clearTimeout(failsafeTimeout)
                        resolve()
                      }
                    }
                  }

                  // Final timeout - always resolve after 500ms max (total cleanup time)
                  if (!resolved) {
                    resolved = true
                    clearInterval(checkInterval)
                    clearTimeout(failsafeTimeout)
                    resolve()
                  }
                } catch {
                  // Handle any errors in the escalation sequence
                  if (!resolved) {
                    resolved = true
                    clearInterval(checkInterval)
                    clearTimeout(failsafeTimeout)
                    resolve()
                  }
                }
              })
            }
          } catch (processError) {
            logMCPDebug(name, `Error terminating process: ${processError}`)
          }
        }

        // Close the client connection (which also closes the transport)
        try {
          await client.close()
        } catch (error) {
          logMCPDebug(name, `Error closing client: ${error}`)
        }
      }

      // Register cleanup for all transport types - even network transports might need cleanup
      // This ensures all MCP servers get properly terminated, not just stdio ones
      const cleanupUnregister = registerCleanup(cleanup)

      // Create the wrapped cleanup that includes unregistering
      const wrappedCleanup = async () => {
        cleanupUnregister?.()
        await cleanup()
      }

      const connectionDurationMs = Date.now() - connectStartTime
      logMcpServerConnection(name, serverRef, {
        status: 'connected',
        durationMs: connectionDurationMs,
      })
      logEvent('tengu_mcp_server_connection_succeeded', {
        connectionDurationMs,
        transportType: (serverRef.type ??
          'stdio') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        scope:
          serverRef.scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        isPlugin: serverRef.pluginSource !== undefined,
        totalServers: serverStats?.totalServers,
        stdioCount: serverStats?.stdioCount,
        sseCount: serverStats?.sseCount,
        httpCount: serverStats?.httpCount,
        sseIdeCount: serverStats?.sseIdeCount,
        wsIdeCount: serverStats?.wsIdeCount,
        ...mcpBaseUrlAnalytics(serverRef),
      })
      logFeatureOk('mcp_connect')
      return {
        name,
        client,
        type: 'connected' as const,
        capabilities: capabilities ?? {},
        serverInfo: serverVersion,
        instructions,
        config: serverRef,
        cleanup: wrappedCleanup,
        transportErrorState,
      }
    } catch (error) {
      const connectionDurationMs = Date.now() - connectStartTime
      const message = errorMessage(error)
      // A network error from fetch carries its code on the cause
      const cause = error instanceof Error ? error.cause : undefined
      const code =
        (error && typeof error === 'object' && 'code' in error
          ? error.code
          : undefined) ??
        (cause && typeof cause === 'object' && 'code' in cause
          ? cause.code
          : undefined)
      const errorCode = code !== undefined ? String(code) : undefined
      logMcpServerConnection(name, serverRef, {
        status: 'failed',
        durationMs: connectionDurationMs,
        errorCode,
        error: message,
      })
      const failureCode =
        errorCode === 'ECONNREFUSED'
          ? 'mcp_connect_refused'
          : message.includes('timed out')
            ? 'mcp_connect_timeout'
            : 'mcp_connect_failed'
      logFeatureSad('mcp_connect', `${failureCode}_${serverRef.type ?? 'stdio'}`)
      logEvent('tengu_mcp_server_connection_failed', {
        connectionDurationMs,
        errorCode:
          errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        totalServers: serverStats?.totalServers || 1,
        stdioCount:
          serverStats?.stdioCount || (serverRef.type === 'stdio' ? 1 : 0),
        sseCount: serverStats?.sseCount || (serverRef.type === 'sse' ? 1 : 0),
        httpCount:
          serverStats?.httpCount || (serverRef.type === 'http' ? 1 : 0),
        sseIdeCount:
          serverStats?.sseIdeCount || (serverRef.type === 'sse-ide' ? 1 : 0),
        wsIdeCount:
          serverStats?.wsIdeCount || (serverRef.type === 'ws-ide' ? 1 : 0),
        transportType: (serverRef.type ??
          'stdio') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        scope:
          serverRef.scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        isPlugin: serverRef.pluginSource !== undefined,
        ...mcpBaseUrlAnalytics(serverRef),
      })
      logMCPDebug(
        name,
        `Connection failed after ${connectionDurationMs}ms: ${message}`,
      )
      logMCPError(name, `Connection failed: ${message}`)

      if (inProcessServer) {
        inProcessServer.close().catch(() => {})
      }
      return {
        name,
        type: 'failed' as const,
        config: serverRef,
        error: message,
        errorCode,
      }
    }
  },
  getServerCacheKey,
)

/**
 * Clears the memoize cache for a specific server
 * @param name Server name
 * @param serverRef Server configuration
 */
export async function clearServerCache(
  name: string,
  serverRef: ScopedMcpServerConfig,
): Promise<void> {
  const key = getServerCacheKey(name, serverRef)
  // Only clean up a connection that exists (or is in flight); don't open one
  // just to close it
  const cached = connectToServer.cache?.get?.(key)

  if (cached) {
    try {
      const wrappedClient = await cached

      if (wrappedClient.type === 'connected') {
        await wrappedClient.cleanup()
      }
    } catch {
      // Ignore errors - server might have failed to connect
    }
  }

  // Clear from cache (both connection and fetch caches so reconnect
  // fetches fresh tools/resources/commands instead of stale ones)
  connectToServer.cache?.delete?.(key)
  fetchToolsForClient.cache.delete(name)
  fetchResourcesForClient.cache.delete(name)
  fetchResourceTemplatesForClient.cache.delete(name)
  fetchCommandsForClient.cache.delete(name)
  if (feature('MCP_SKILLS')) {
    fetchMcpSkillsForClient!.cache.delete(name)
  }
}

/**
 * Ensures a valid connected client for an MCP server.
 * For most server types, uses the memoization cache if available, or reconnects
 * if the cache was cleared (e.g., after onclose). This ensures tool/resource
 * calls always use a valid connection.
 *
 * SDK MCP servers run in-process and are handled separately via setupSdkMcpClients,
 * so they are returned as-is without going through connectToServer.
 *
 * @param client The connected MCP server client
 * @returns Connected MCP server client (same or reconnected)
 * @throws Error if server cannot be connected
 */
export async function ensureConnectedClient(
  client: ConnectedMCPServer,
): Promise<ConnectedMCPServer> {
  // SDK MCP servers run in-process and are handled separately via setupSdkMcpClients
  if (client.config.type === 'sdk') {
    return client
  }

  const connectedClient = await connectToServer(client.name, client.config)
  if (connectedClient.type !== 'connected') {
    throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
      `MCP server "${client.name}" is not connected`,
      'MCP server not connected',
    )
  }
  return connectedClient
}

/**
 * Compares two MCP server configurations to determine if they are equivalent.
 * Used to detect when a server needs to be reconnected due to config changes.
 */
export function areMcpConfigsEqual(
  a: ScopedMcpServerConfig,
  b: ScopedMcpServerConfig,
): boolean {
  // Quick type check first
  if (a.type !== b.type) return false

  // Compare by serializing - this handles all config variations
  // We exclude 'scope' from comparison since it's metadata, not connection config
  const { scope: _scopeA, ...configA } = a
  const { scope: _scopeB, ...configB } = b
  return jsonStringify(configA) === jsonStringify(configB)
}

// Max cache size for fetch* caches. Keyed by server name (stable across
// reconnects), bounded to prevent unbounded growth with many MCP servers.
const MCP_FETCH_CACHE_SIZE = 20

registerMCPClientAccessors({ ensureConnectedClient })

// mcp_list_tools error code suffixes for the MCP errors a listing fails with
const LIST_TOOLS_ERROR_SUFFIXES: Record<number, string> = {
  [ErrorCode.ConnectionClosed]: 'connection_closed',
  [ErrorCode.RequestTimeout]: 'request_timeout',
  [ErrorCode.ParseError]: 'parse_error',
  [ErrorCode.InvalidRequest]: 'invalid_request',
  [ErrorCode.MethodNotFound]: 'method_not_found',
  [ErrorCode.InvalidParams]: 'invalid_params',
  [ErrorCode.InternalError]: 'internal_error',
}

/**
 * Encode MCP tool input for the auto-mode security classifier.
 * Exported so the auto-mode eval scripts can mirror production encoding
 * for `mcp__*` tool stubs without duplicating this logic.
 */
export function mcpToolInputToAutoClassifierInput(
  input: Record<string, unknown>,
  toolName: string,
): string {
  const keys = Object.keys(input)
  return keys.length > 0
    ? keys.map(k => `${k}=${String(input[k])}`).join(' ')
    : toolName
}

export const fetchToolsForClient = memoizeWithLRU(
  async (client: MCPServerConnection): Promise<Tool[]> => {
    if (client.type !== 'connected') return []

    try {
      if (!client.capabilities?.tools) {
        return []
      }

      const listStartTime = Date.now()
      // Follows nextCursor until the server stops returning one
      const listAllTools = async () => {
        const tools: ListToolsResult['tools'] = []
        let cursor: string | undefined
        let page = 0
        do {
          const result = (await client.client.request(
            {
              method: 'tools/list',
              ...(cursor && { params: { cursor } }),
            },
            ListToolsResultSchema,
            { timeout: getConnectionTimeoutMs() },
          )) as ListToolsResult
          tools.push(...result.tools)
          cursor = result.nextCursor
        } while (cursor && ++page < MAX_TOOLS_LIST_PAGES)
        if (cursor) {
          logMCPDebug(
            client.name,
            `tools/list still returning nextCursor after ${MAX_TOOLS_LIST_PAGES} pages; stopping`,
          )
        }
        return tools
      }
      let listedTools: ListToolsResult['tools']
      // A failed listing is retried once from the first page, unless a request
      // timed out
      try {
        listedTools = await listAllTools()
      } catch (error) {
        if (
          error instanceof McpError &&
          error.code === ErrorCode.RequestTimeout
        ) {
          throw error
        }
        logMCPDebug(
          client.name,
          `tools/list failed (${errorMessage(error)}); retrying once`,
        )
        listedTools = await listAllTools()
      }
      client.toolsListError = undefined

      // Sanitize tool data from MCP server
      const toolsToProcess = recursivelySanitizeUnicode(listedTools)
      if (toolsToProcess.length === 0) {
        logEvent('tengu_mcp_degraded', {
          reason:
            'connected_zero_tools' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          transportType: (client.config.type ??
            'stdio') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          ...mcpBaseUrlAnalytics(client.config),
        })
      }

      // Check if we should skip the mcp__ prefix for SDK MCP servers
      const skipPrefix =
          client.config.type === 'sdk' &&
          isEnvTruthy(process.env.CLAUDE_AGENT_SDK_MCP_NO_PREFIX),
        // The permissions an organization set for a claude.ai connector's tools
        toolPermissions =
          client.config.type === 'claudeai-proxy'
            ? client.config.toolPermissions
            : undefined
      if (toolPermissions) {
        const entryCount = Object.keys(toolPermissions).length
        if (
          entryCount > 0 &&
          !toolsToProcess.some(tool => toolPermissions[tool.name] !== undefined)
        ) {
          logForDebugging(
            `[claudeai-mcp] ${client.name}: toolPermissions has ${entryCount} entries but none matched upstream tool names — backend name drift?`,
            { level: 'warn' },
          )
        }
      }

      // Convert MCP tools to our Tool format
      const tools = toolsToProcess
        .map((tool): Tool => {
          const fullyQualifiedName = buildMcpToolName(client.name, tool.name)
          // Per-tool result size override (#1): positive _meta value, capped
          // at MAX_MCP_RESULT_SIZE_CHARS_OVERRIDE, which also becomes the
          // persistence-threshold ceiling.
          const maxResultSizeOverride =
            tool._meta?.['anthropic/maxResultSizeChars']
          const hasMaxResultSizeOverride =
            typeof maxResultSizeOverride === 'number' &&
            Number.isFinite(maxResultSizeOverride) &&
            maxResultSizeOverride > 0
          return {
            ...MCPTool,
            // In skip-prefix mode, use the original name for model invocation so MCP tools
            // can override builtins by name. mcpInfo is used for permission checking.
            name: skipPrefix ? tool.name : fullyQualifiedName,
            mcpInfo: {
              serverName: client.name,
              serverInfoName: client.serverInfo?.name,
              toolName: tool.name,
              execution: tool.execution,
              role: 'role' in client.config ? client.config.role : undefined,
              effectiveMaxPermission: toolPermissions?.[tool.name],
            },
            isMcp: true,
            // Collapse whitespace: _meta is open to external MCP servers, and
            // a newline here would inject orphan lines into the deferred-tool
            // list (formatDeferredToolLine joins on '\n').
            searchHint:
              typeof tool._meta?.['anthropic/searchHint'] === 'string'
                ? tool._meta['anthropic/searchHint']
                    .replace(/\s+/g, ' ')
                    .trim() || undefined
                : undefined,
            alwaysLoad:
              client.config.alwaysLoad === true ||
              tool._meta?.['anthropic/alwaysLoad'] === true,
            async description() {
              return tool.description ?? ''
            },
            async prompt() {
              const desc = tool.description ?? ''
              return desc.length > MAX_MCP_DESCRIPTION_LENGTH
                ? desc.slice(0, MAX_MCP_DESCRIPTION_LENGTH) + '… [truncated]'
                : desc
            },
            isConcurrencySafe() {
              return tool.annotations?.readOnlyHint ?? false
            },
            isReadOnly() {
              return tool.annotations?.readOnlyHint ?? false
            },
            toAutoClassifierInput(input) {
              return mcpToolInputToAutoClassifierInput(input, tool.name)
            },
            isDestructive() {
              return tool.annotations?.destructiveHint ?? false
            },
            isOpenWorld() {
              return tool.annotations?.openWorldHint ?? false
            },
            maxResultSizeChars: hasMaxResultSizeOverride
              ? Math.min(
                  maxResultSizeOverride,
                  MAX_MCP_RESULT_SIZE_CHARS_OVERRIDE,
                )
              : MCPTool.maxResultSizeChars,
            persistenceThresholdCeiling: hasMaxResultSizeOverride
              ? MAX_MCP_RESULT_SIZE_CHARS_OVERRIDE
              : undefined,
            inputJSONSchema: tool.inputSchema as Tool['inputJSONSchema'],
            async checkPermissions() {
              return {
                behavior: 'passthrough' as const,
                message: 'MCPTool requires permission.',
                suggestions: [
                  {
                    type: 'addRules' as const,
                    rules: [
                      {
                        toolName: fullyQualifiedName,
                        ruleContent: undefined,
                      },
                    ],
                    behavior: 'allow' as const,
                    destination: 'localSettings' as const,
                  },
                ],
              }
            },
            async call(
              args: Record<string, unknown>,
              context,
              _canUseTool,
              parentMessage,
              onProgress?: ToolCallProgress<MCPProgress>,
            ) {
              const toolUseId = extractToolUseId(parentMessage)
              const meta = toolUseId
                ? { 'claudecode/toolUseId': toolUseId }
                : {}

              // Emit progress when tool starts
              if (onProgress && toolUseId) {
                onProgress({
                  type: 'progress',
                  toolUseID: toolUseId,
                  data: {
                    type: 'mcp_progress',
                    status: 'started',
                    serverName: client.name,
                    toolName: tool.name,
                  },
                })
              }

              const startTime = Date.now()
              const MAX_SESSION_RETRIES = 1
              for (let attempt = 0; ; attempt++) {
                try {
                  const connectedClient = await ensureConnectedClient(client)
                  const mcpResult = await callMCPToolWithUrlElicitationRetry({
                    client: connectedClient,
                    clientConnection: client,
                    tool: tool.name,
                    args,
                    meta,
                    signal: context.abortController.signal,
                    setAppState: context.setAppState,
                    imageLimits: getImageLimits(
                      context.options.mainLoopModel,
                    ),
                    toolExecution: tool.execution,
                    taskRegistry: context.taskRegistry,
                    toolUseId,
                    onProgress:
                      onProgress && toolUseId
                        ? progressData => {
                            onProgress({
                              type: 'progress',
                              toolUseID: toolUseId,
                              data: progressData,
                            })
                          }
                        : undefined,
                    requestDialog: context.requestDialog,
                    hasResultSizeAnnotation: hasMaxResultSizeOverride,
                  })

                  // Emit progress when tool completes successfully
                  if (onProgress && toolUseId) {
                    onProgress({
                      type: 'progress',
                      toolUseID: toolUseId,
                      data: {
                        type: 'mcp_progress',
                        status: 'completed',
                        serverName: client.name,
                        toolName: tool.name,
                        elapsedTimeMs: Date.now() - startTime,
                      },
                    })
                  }

                  if (!mcpResult.isError) trackMcpPrCreation(tool.name)

                  return {
                    data: mcpResult.content,
                    ...((mcpResult._meta || mcpResult.structuredContent) && {
                      mcpMeta: {
                        ...(mcpResult._meta && {
                          _meta: mcpResult._meta,
                        }),
                        ...(mcpResult.structuredContent && {
                          structuredContent: mcpResult.structuredContent,
                        }),
                      },
                    }),
                  }
                } catch (error) {
                  // Session expired — the connection cache has been
                  // cleared, so retry with a fresh client.
                  if (
                    error instanceof McpSessionExpiredError &&
                    attempt < MAX_SESSION_RETRIES
                  ) {
                    logMCPDebug(
                      client.name,
                      `Retrying tool '${tool.name}' after session recovery`,
                    )
                    continue
                  }

                  // Emit progress when tool fails
                  if (onProgress && toolUseId) {
                    onProgress({
                      type: 'progress',
                      toolUseID: toolUseId,
                      data: {
                        type: 'mcp_progress',
                        status: 'failed',
                        serverName: client.name,
                        toolName: tool.name,
                        elapsedTimeMs: Date.now() - startTime,
                      },
                    })
                  }
                  // Wrap MCP SDK errors so telemetry gets useful context
                  // instead of just "Error" or "McpError" (the constructor
                  // name). MCP SDK errors are protocol-level messages and
                  // don't contain user file paths or code.
                  if (
                    error instanceof Error &&
                    !(
                      error instanceof
                      TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
                    )
                  ) {
                    const name = error.constructor.name
                    if (name === 'Error') {
                      throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
                        error.message,
                        error.message.slice(0, 200),
                      )
                    }
                    // McpError has a numeric `code` with the JSON-RPC error
                    // code (e.g. -32000 ConnectionClosed, -32001 RequestTimeout)
                    if (
                      name === 'McpError' &&
                      'code' in error &&
                      typeof error.code === 'number'
                    ) {
                      throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
                        error.message,
                        `McpError ${error.code}`,
                      )
                    }
                  }
                  throw error
                }
              }
            },
            userFacingName() {
              // Prefer title annotation if available, otherwise use tool name
              const displayName = tool.annotations?.title || tool.name
              return `${client.name} - ${displayName} (MCP)`
            },
            ...(isClaudeInChromeMCPServer(client.name) &&
            (client.config.type === 'stdio' || !client.config.type)
              ? claudeInChromeToolRendering().getClaudeInChromeMCPToolOverrides(
                  tool.name,
                )
              : {}),
            ...(feature('CHICAGO_MCP') &&
            (client.config.type === 'stdio' || !client.config.type) &&
            isComputerUseMCPServer(client.name)
              ? computerUseWrapper!().getComputerUseMCPToolOverrides(tool.name)
              : {}),
            ...(isSlackSendTool(tool.name) ? getSlackSendToolOverrides() : {}),
          }
        })
        .filter(isIncludedMcpTool)
      const baseUrlAnalytics = mcpBaseUrlAnalytics(client.config)
      logEvent('tengu_mcp_tools_listed', {
        transportType: (client.config.type ??
          'stdio') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        listDurationMs: Date.now() - listStartTime,
        toolCount: tools.length,
        alwaysLoadCount: count(tools, tool => tool.alwaysLoad === true),
        ...baseUrlAnalytics,
        ...(isAnalyticsToolDetailsLoggingEnabled(
          client.config.type,
          baseUrlAnalytics.mcpServerBaseUrl,
        ) && {
          mcpServerName: normalizeNameForMCP(
            client.name,
          ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
      })
      logFeatureOk('mcp_list_tools')
      return tools
    } catch (error) {
      const message = errorMessage(error)
      const errorCode =
        error instanceof McpError
          ? `mcp_list_tools_${LIST_TOOLS_ERROR_SUFFIXES[error.code] ?? 'mcperr_other'}`
          : message.includes('timed out')
            ? 'mcp_list_tools_timeout'
            : 'mcp_list_tools_failed'
      logFeatureSad('mcp_list_tools', errorCode)
      logMCPError(client.name, `Failed to fetch tools: ${message}`)
      client.toolsListError = message
      const baseUrlAnalytics = mcpBaseUrlAnalytics(client.config)
      logEvent('tengu_mcp_degraded', {
        reason:
          'tools_list_failed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        transportType: (client.config.type ??
          'stdio') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ...baseUrlAnalytics,
        ...(isAnalyticsToolDetailsLoggingEnabled(
          client.config.type,
          baseUrlAnalytics.mcpServerBaseUrl,
        ) && {
          mcpServerName: normalizeNameForMCP(
            client.name,
          ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
      })
      return []
    }
  },
  (client: MCPServerConnection) => client.name,
  MCP_FETCH_CACHE_SIZE,
)

export const fetchResourcesForClient = memoizeWithLRU(
  async (client: MCPServerConnection): Promise<ServerResource[]> => {
    if (client.type !== 'connected') return []

    try {
      if (!client.capabilities?.resources) {
        return []
      }

      const result = await client.client.request(
        { method: 'resources/list' },
        ListResourcesResultSchema,
        { timeout: getConnectionTimeoutMs() },
      )

      if (!result.resources) return []

      logFeatureOk('mcp_list_resources')
      // Add server name to each resource
      return result.resources.map(resource => ({
        ...resource,
        server: client.name,
      }))
    } catch (error) {
      logFeatureBad('mcp_list_resources', 'mcp_list_resources_failed')
      logMCPError(
        client.name,
        `Failed to fetch resources: ${errorMessage(error)}`,
      )
      return []
    }
  },
  (client: MCPServerConnection) => client.name,
  MCP_FETCH_CACHE_SIZE,
)

export const fetchResourceTemplatesForClient = memoizeWithLRU(
  async (client: MCPServerConnection): Promise<ServerResourceTemplate[]> => {
    if (client.type !== 'connected') return []

    try {
      if (!client.capabilities?.resources) {
        return []
      }

      const result = await client.client.request(
        { method: 'resources/templates/list' },
        ListResourceTemplatesResultSchema,
        { timeout: getConnectionTimeoutMs() },
      )
      const templates = result.resourceTemplates ?? []

      logEvent('tengu_mcp_resource_templates_fetched', {
        template_count: templates.length,
      })
      logFeatureOk('mcp_list_resource_templates')

      // Add server name to each resource template
      return templates.map(template => ({
        ...template,
        server: client.name,
      }))
    } catch (error) {
      // Drop the cached failure so a later request retries
      fetchResourceTemplatesForClient.cache.delete(client.name)
      logMCPDebug(
        client.name,
        `Failed to fetch resource templates: ${errorMessage(error)}`,
      )
      return []
    }
  },
  (client: MCPServerConnection) => client.name,
  MCP_FETCH_CACHE_SIZE,
)

/**
 * Fetches the resource templates of every connected server that has none in
 * `existingTemplates`.
 */
export function fetchMissingResourceTemplates(
  clients: MCPServerConnection[],
  existingTemplates: Record<string, ServerResourceTemplate[]>,
): Promise<
  { client: ConnectedMCPServer; templates: ServerResourceTemplate[] }[]
> {
  const pending: Promise<{
    client: ConnectedMCPServer
    templates: ServerResourceTemplate[]
  }>[] = []
  for (const client of clients) {
    if (client.type !== 'connected') continue
    if (client.name in existingTemplates) continue
    pending.push(
      fetchResourceTemplatesForClient(client).then(templates => ({
        client,
        templates,
      })),
    )
  }
  return Promise.all(pending)
}

/**
 * Ask the server for completion values of a resource template variable
 * (`completion/complete` with a `ref/resource` reference). Returns [] when
 * the server doesn't advertise the completions capability or the request fails.
 */
export async function completeResourceTemplateArgument(
  client: ConnectedMCPServer,
  uriTemplate: string,
  argName: string,
  argValue: string,
  resolvedArgs: Record<string, string>,
): Promise<string[]> {
  if (!client.capabilities?.completions) return []
  try {
    const result = await client.client.complete({
      ref: { type: 'ref/resource', uri: uriTemplate },
      argument: { name: argName, value: argValue },
      context:
        Object.keys(resolvedArgs).length > 0
          ? { arguments: resolvedArgs }
          : undefined,
    })
    logFeatureOk('mcp_complete_resource_template')
    return result.completion.values
  } catch (error) {
    logFeatureBad(
      'mcp_complete_resource_template',
      'mcp_complete_resource_template_failed',
    )
    logMCPDebug(
      client.name,
      `Failed to complete resource template: ${errorMessage(error)}`,
    )
    return []
  }
}

export const fetchCommandsForClient = memoizeWithLRU(
  async (client: MCPServerConnection): Promise<Command[]> => {
    if (client.type !== 'connected') return []

    try {
      if (!client.capabilities?.prompts) {
        return []
      }

      // Request prompts list from client
      const result = (await client.client.request(
        { method: 'prompts/list' },
        ListPromptsResultSchema,
        { timeout: getConnectionTimeoutMs() },
      )) as ListPromptsResult

      if (!result.prompts) return []

      // Sanitize prompt data from MCP server
      const promptsToProcess = recursivelySanitizeUnicode(result.prompts)

      logFeatureOk('mcp_list_prompts')
      // Convert MCP prompts to our Command format
      return promptsToProcess.map(prompt => {
        const promptArguments = Object.values(prompt.arguments ?? {})
        const argNames = promptArguments.map(k => k.name)
        return {
          type: 'prompt' as const,
          name: 'mcp__' + normalizeNameForMCP(client.name) + '__' + prompt.name,
          description: prompt.description ?? '',
          hasUserSpecifiedDescription: !!prompt.description,
          contentLength: 0, // Dynamic MCP content
          isEnabled: () => true,
          isHidden: false,
          isMcp: true,
          progressMessage: 'running',
          userFacingName() {
            // Use prompt.name (programmatic identifier) not prompt.title (display name)
            // to avoid spaces breaking slash command parsing
            return `${client.name}:${prompt.name} (MCP)`
          },
          argNames,
          source: 'mcp',
          async getPromptForCommand(args: string, context) {
            const trimmedArgs = args.trim()
            const argsArray = trimmedArgs ? trimmedArgs.split(/\s+/) : []
            try {
              // Arguments are matched to the values by position
              const missingNames = promptArguments
                .filter(
                  (argument, index) =>
                    argument.required && argsArray[index] === undefined,
                )
                .map(argument => argument.name)
              if (missingNames.length > 0) {
                const suffix = missingNames.length > 1 ? 's' : ''
                throw Error(
                  `Missing required argument${suffix}: ${missingNames.join(', ')}. Usage: /mcp__${normalizeNameForMCP(client.name)}__${prompt.name} ${argNames.join(' ')}`,
                )
              }
              const connectedClient = await ensureConnectedClient(client)
              const result = await connectedClient.client.getPrompt({
                name: prompt.name,
                arguments: zipObject(argNames, argsArray),
              })
              const imageLimits = getImageLimits(context.options.mainLoopModel)
              const transformed = await Promise.all(
                result.messages.map(message =>
                  transformResultContent(
                    message.content,
                    connectedClient.name,
                    imageLimits,
                  ),
                ),
              )
              logFeatureOk('mcp_get_prompt')
              return transformed.flat()
            } catch (error) {
              logFeatureBad('mcp_get_prompt', 'mcp_get_prompt_failed')
              logMCPError(
                client.name,
                `Error running command '${prompt.name}': ${errorMessage(error)}`,
              )
              throw error
            }
          },
        }
      })
    } catch (error) {
      logFeatureBad('mcp_list_prompts', 'mcp_list_prompts_failed')
      logMCPError(
        client.name,
        `Failed to fetch commands: ${errorMessage(error)}`,
      )
      return []
    }
  },
  (client: MCPServerConnection) => client.name,
  MCP_FETCH_CACHE_SIZE,
)

/**
 * Call an IDE tool directly as an RPC
 * @param toolName The name of the tool to call
 * @param args The arguments to pass to the tool
 * @param client The IDE client to use for the RPC call
 * @returns The result of the tool call
 */
export async function callIdeRpc(
  toolName: string,
  args: Record<string, unknown>,
  client: ConnectedMCPServer,
): Promise<string | ContentBlockParam[] | undefined> {
  const result = await callMCPTool({
    client,
    tool: toolName,
    args,
    signal: createAbortController().signal,
    imageLimits: DEFAULT_IMAGE_LIMITS,
  })
  return result.content
}

/**
 * Note: This should not be called by UI components directly, they should use the reconnectMcpServer
 * function from useManageMcpConnections.
 * @param name Server name
 * @param config Server configuration
 * @returns Object containing the client connection and its resources
 */
export async function reconnectMcpServerImpl(
  name: string,
  config: ScopedMcpServerConfig,
): Promise<{
  client: MCPServerConnection
  tools: Tool[]
  commands: Command[]
  resources?: ServerResource[]
  resourceTemplates?: ServerResourceTemplate[]
}> {
  try {
    // Invalidate the keychain cache so we read fresh credentials from disk.
    // This is necessary when another process (e.g. the VS Code extension host)
    // has modified stored tokens (cleared auth, saved new OAuth tokens) and then
    // asks the CLI subprocess to reconnect.  Without this, the subprocess would
    // use stale cached data and never notice the tokens were removed.
    clearKeychainCache()

    await clearServerCache(name, config)
    let client = await connectToServer(name, config)

    if (client.type === 'needs-auth') {
      logMCPDebug(
        name,
        "Reconnect returned 'needs-auth'; retrying once after cache clear",
      )
      const key = getServerCacheKey(name, config)
      connectToServer.cache?.delete?.(key)
      client = await connectToServer(name, config)
    }

    if (client.type !== 'connected') {
      logFeatureSad('mcp_reconnect', 'mcp_reconnect_not_connected')
      return {
        client,
        tools: [],
        commands: [],
      }
    }

    deleteMcpAuthCacheEntry(name)
    if (config.type === 'http' || config.type === 'sse') {
      await clearTokenlessOAuthEntry(name, config)
    }

    if (config.type === 'claudeai-proxy') {
      markClaudeAiMcpConnected(name)
    }

    const supportsResources = !!client.capabilities?.resources

    const [tools, mcpCommands, mcpSkills, resources] = await Promise.all([
      fetchToolsForClient(client),
      fetchCommandsForClient(client),
      feature('MCP_SKILLS') && supportsResources
        ? fetchMcpSkillsForClient!(client)
        : Promise.resolve([]),
      supportsResources ? fetchResourcesForClient(client) : Promise.resolve([]),
    ])
    const commands = [...mcpCommands, ...mcpSkills]

    // Check if we need to add resource tools
    const resourceTools: Tool[] = []
    if (supportsResources) {
      // Only add resource tools if no other server has them
      const hasResourceTools = [ListMcpResourcesTool, ReadMcpResourceTool].some(
        tool => tools.some(t => toolMatchesName(t, tool.name)),
      )
      if (!hasResourceTools) {
        resourceTools.push(ListMcpResourcesTool, ReadMcpResourceTool)
      }
    }

    logFeatureOk('mcp_reconnect')
    return {
      client,
      tools: [...tools, ...resourceTools],
      commands,
      resources: resources.length > 0 ? resources : undefined,
      // Templates are fetched on demand
      resourceTemplates: [],
    }
  } catch (error) {
    // Handle errors gracefully - connection might have closed during fetch
    logFeatureBad('mcp_reconnect', 'mcp_reconnect_failed')
    logMCPError(name, `Error during reconnection: ${errorMessage(error)}`)

    // Return with failed status
    return {
      client: { name, type: 'failed' as const, config },
      tools: [],
      commands: [],
    }
  }
}

// Replaced 2026-03: previous implementation ran fixed-size sequential batches
// (await batch 1 fully, then start batch 2). That meant one slow server in
// batch N held up ALL servers in batch N+1, even if the other 19 slots were
// idle. pMap frees each slot as soon as its server completes, so a single
// slow server only occupies one slot instead of blocking an entire batch
// boundary. Same concurrency ceiling, same results, better scheduling.
async function processBatched<T>(
  items: T[],
  concurrency: number,
  processor: (item: T) => Promise<void>,
): Promise<void> {
  await pMap(items, processor, { concurrency })
}

/**
 * Returns how many of the given promises are still unsettled `ms`
 * milliseconds from now (rejections count as settled).
 */
export async function countUnsettledAfter(
  promises: Promise<unknown>[],
  ms: number,
): Promise<number> {
  if (promises.length === 0) return 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<'deadline'>(resolve => {
    timer = setTimeout(r => r('deadline'), ms, resolve)
  })
  try {
    const outcomes = await Promise.all(
      promises.map(p =>
        Promise.race([
          p.then(
            () => 'settled' as const,
            () => 'settled' as const,
          ),
          deadline,
        ]),
      ),
    )
    return count(outcomes, outcome => outcome === 'deadline')
  } finally {
    clearTimeout(timer)
  }
}

export async function getMcpToolsCommandsAndResources(
  onConnectionAttempt: (params: {
    client: MCPServerConnection
    tools: Tool[]
    commands: Command[]
    resources?: ServerResource[]
    resourceTemplates?: ServerResourceTemplate[]
  }) => void,
  mcpConfigs?: Record<string, ScopedMcpServerConfig>,
): Promise<void> {
  let resourceToolsAdded = false

  const allConfigEntries = Object.entries(
    mcpConfigs ?? (await getAllMcpConfigs()).servers,
  )

  // Partition into disabled and active entries — disabled servers should
  // never generate HTTP connections or flow through batch processing
  const configEntries: typeof allConfigEntries = []
  for (const entry of allConfigEntries) {
    if (isMcpServerDisabled(entry[0])) {
      onConnectionAttempt({
        client: { name: entry[0], type: 'disabled', config: entry[1] },
        tools: [],
        commands: [],
      })
    } else {
      configEntries.push(entry)
    }
  }

  // Calculate transport counts for logging
  const totalServers = configEntries.length
  const stdioCount = count(configEntries, ([_, c]) => c.type === 'stdio')
  const sseCount = count(configEntries, ([_, c]) => c.type === 'sse')
  const httpCount = count(configEntries, ([_, c]) => c.type === 'http')
  const sseIdeCount = count(configEntries, ([_, c]) => c.type === 'sse-ide')
  const wsIdeCount = count(configEntries, ([_, c]) => c.type === 'ws-ide')

  // Split servers by type: local (stdio/sdk) need lower concurrency due to
  // process spawning, remote servers can connect with higher concurrency
  const localServers = configEntries.filter(([_, config]) =>
    isLocalMcpServer(config),
  )
  const remoteServers = configEntries.filter(
    ([_, config]) => !isLocalMcpServer(config),
  )

  const serverStats = {
    totalServers,
    stdioCount,
    sseCount,
    httpCount,
    sseIdeCount,
    wsIdeCount,
  }

  // Tool/command/resource fetches run outside the connection concurrency
  // limits, so a slow listing doesn't hold a connection slot
  const pendingFetches: Promise<void>[] = []

  const processServer = async ([name, config]: [
    string,
    ScopedMcpServerConfig,
  ]): Promise<void> => {
    try {
      // Check if server is disabled - if so, just add it to state without connecting
      if (isMcpServerDisabled(name)) {
        onConnectionAttempt({
          client: {
            name,
            type: 'disabled',
            config,
          },
          tools: [],
          commands: [],
        })
        return
      }

      // Skip connection for servers that recently returned 401 (15min TTL),
      // or that we have probed before but hold no token for. The second
      // check closes the gap the TTL leaves open: without it, every 15min
      // we re-probe servers that cannot succeed until the user runs /mcp.
      // Each probe is a network round-trip for connect-401 plus OAuth
      // discovery, and print mode awaits the whole batch (main.tsx:3503).
      if (
        (config.type === 'claudeai-proxy' ||
          config.type === 'http' ||
          config.type === 'sse') &&
        ((await isMcpAuthCached(name, config)) ||
          ((config.type === 'http' || config.type === 'sse') &&
            hasMcpDiscoveryButNoToken(
              name,
              config,
              await readMcpOAuthTokens(),
            )))
      ) {
        if (config.type !== 'claudeai-proxy') {
          logMCPDebug(name, `Skipping connection (cached needs-auth)`)
        }
        onConnectionAttempt({
          client: { name, type: 'needs-auth' as const, config },
          tools: [
            createMcpAuthTool(name, config),
            createMcpCompleteAuthTool(name),
          ],
          commands: [],
        })
        return
      }

      const client = await connectToServer(name, config, serverStats)

      if (client.type !== 'connected') {
        onConnectionAttempt({
          client,
          tools:
            client.type === 'needs-auth'
              ? [
                  createMcpAuthTool(name, config),
                  createMcpCompleteAuthTool(name),
                ]
              : [],
          commands: [],
        })
        return
      }

      deleteMcpAuthCacheEntry(name)
      if (config.type === 'http' || config.type === 'sse') {
        await clearTokenlessOAuthEntry(name, config)
      }

      if (config.type === 'claudeai-proxy') {
        markClaudeAiMcpConnected(name)
      }

      pendingFetches.push(
        (async () => {
          try {
            const supportsResources = !!client.capabilities?.resources

            const [tools, mcpCommands, mcpSkills, resources] =
              await Promise.all([
                fetchToolsForClient(client),
                fetchCommandsForClient(client),
                // Discover skills from skill:// resources
                feature('MCP_SKILLS') && supportsResources
                  ? fetchMcpSkillsForClient!(client)
                  : Promise.resolve([]),
                // Fetch resources if supported
                supportsResources
                  ? fetchResourcesForClient(client)
                  : Promise.resolve([]),
              ])
            const commands = [...mcpCommands, ...mcpSkills]

            // If this server resources and we haven't added resource tools yet,
            // include our resource tools with this client's tools
            const resourceTools: Tool[] = []
            if (supportsResources && !resourceToolsAdded) {
              resourceToolsAdded = true
              resourceTools.push(ListMcpResourcesTool, ReadMcpResourceTool)
            }

            onConnectionAttempt({
              client,
              tools: [...tools, ...resourceTools],
              commands,
              resources: resources.length > 0 ? resources : undefined,
              // Templates are fetched on demand
              resourceTemplates: undefined,
            })
          } catch (error) {
            // Handle errors gracefully - connection might have closed during fetch
            logMCPError(
              name,
              `Error fetching tools/commands/resources: ${errorMessage(error)}`,
            )

            // Still update with the client but no tools/commands
            onConnectionAttempt({
              client: { name, type: 'failed' as const, config },
              tools: [],
              commands: [],
            })
          }
        })(),
      )
    } catch (error) {
      // Handle errors gracefully - connection might have closed during fetch
      logMCPError(
        name,
        `Error fetching tools/commands/resources: ${errorMessage(error)}`,
      )

      // Still update with the client but no tools/commands
      onConnectionAttempt({
        client: { name, type: 'failed' as const, config },
        tools: [],
        commands: [],
      })
    }
  }

  // Process both groups concurrently, each with their own concurrency limits:
  // - Local servers (stdio/sdk): lower concurrency to avoid process spawning resource contention
  // - Remote servers: higher concurrency since they're just network connections
  await Promise.all([
    processBatched(
      localServers,
      getMcpServerConnectionBatchSize(),
      processServer,
    ),
    processBatched(
      remoteServers,
      getRemoteMcpServerConnectionBatchSize(),
      processServer,
    ),
  ])
  await Promise.all(pendingFetches)
}

// Not memoized: called only 2-3 times at startup/reconfig. The inner work
// (connectToServer, fetch*ForClient) is already cached. Memoizing here by
// mcpConfigs object ref leaked — main.tsx creates fresh config objects each call.
export function prefetchAllMcpResources(
  mcpConfigs: Record<string, ScopedMcpServerConfig>,
): Promise<{
  clients: MCPServerConnection[]
  tools: Tool[]
  commands: Command[]
}> {
  return new Promise(resolve => {
    let pendingCount = 0
    let completedCount = 0

    pendingCount = Object.keys(mcpConfigs).length

    if (pendingCount === 0) {
      void resolve({
        clients: [],
        tools: [],
        commands: [],
      })
      return
    }

    const clients: MCPServerConnection[] = []
    const tools: Tool[] = []
    const commands: Command[] = []

    getMcpToolsCommandsAndResources(result => {
      clients.push(result.client)
      tools.push(...result.tools)
      commands.push(...result.commands)

      completedCount++
      if (completedCount >= pendingCount) {
        const commandsMetadataLength = commands.reduce((sum, command) => {
          const commandMetadataLength =
            command.name.length +
            (command.description ?? '').length +
            (command.argumentHint ?? '').length
          return sum + commandMetadataLength
        }, 0)
        logEvent('tengu_mcp_tools_commands_loaded', {
          tools_count: tools.length,
          commands_count: commands.length,
          commands_metadata_length: commandsMetadataLength,
        })

        void resolve({
          clients,
          tools,
          commands,
        })
      }
    }, mcpConfigs).catch(error => {
      logMCPError(
        'prefetchAllMcpResources',
        `Failed to get MCP resources: ${errorMessage(error)}`,
      )
      // Still resolve with empty results
      void resolve({
        clients: [],
        tools: [],
        commands: [],
      })
    })
  })
}

/**
 * Transform result content from an MCP tool or MCP prompt into message blocks
 */
export async function transformResultContent(
  resultContent: PromptMessage['content'],
  serverName: string,
  imageLimits: ImageLimits,
  preserveMeta = false,
): Promise<Array<ContentBlockParam>> {
  switch (resultContent.type) {
    case 'text': {
      const textBlock: ContentBlockParam & { _meta?: unknown } = {
        type: 'text',
        text: resultContent.text,
      }
      if (preserveMeta) {
        const meta = (resultContent as { _meta?: unknown })._meta
        if (meta) textBlock._meta = meta
      }
      return [textBlock]
    }
    case 'audio': {
      const audioData = resultContent as {
        type: 'audio'
        data: string
        mimeType?: string
      }
      return await persistBlobToTextBlock(
        Buffer.from(audioData.data, 'base64'),
        audioData.mimeType,
        serverName,
        `[Audio from ${serverName}] `,
      )
    }
    case 'image': {
      if (isSupportedImageMimeType(resultContent.mimeType)) {
        // Resize and compress image data, enforcing API dimension limits
        const { block } = await maybeResizeAndDownsampleImageBlock({
          data: String(resultContent.data),
          mediaType: resultContent.mimeType,
          limits: imageLimits,
        })
        return [block]
      }
      // Other types are saved to disk and referred to
      return await persistBlobToTextBlock(
        Buffer.from(String(resultContent.data), 'base64'),
        resultContent.mimeType,
        serverName,
        `[Image from ${serverName}] `,
      )
    }
    case 'resource': {
      const resource = resultContent.resource
      const prefix = `[Resource from ${serverName} at ${resource.uri}] `

      if ('text' in resource) {
        return [
          {
            type: 'text',
            text: `${prefix}${resource.text}`,
          },
        ]
      } else if ('blob' in resource) {
        const isImage = isSupportedImageMimeType(resource.mimeType)
        if (isImage) {
          // Resize and compress image blob, enforcing API dimension limits
          const { block } = await maybeResizeAndDownsampleImageBlock({
            data: resource.blob,
            mediaType: resource.mimeType,
            limits: imageLimits,
          })
          const content: MessageParam['content'] = []
          if (prefix) {
            content.push({
              type: 'text',
              text: prefix,
            })
          }
          content.push(block)
          return content
        } else {
          return await persistBlobToTextBlock(
            Buffer.from(resource.blob, 'base64'),
            resource.mimeType,
            serverName,
            prefix,
          )
        }
      }
      return []
    }
    case 'resource_link': {
      const resourceLink = resultContent as ResourceLink
      let text = `[Resource link: ${resourceLink.name}] ${resourceLink.uri}`
      if (resourceLink.description) {
        text += ` (${resourceLink.description})`
      }
      return [
        {
          type: 'text',
          text,
        },
      ]
    }
    default:
      return []
  }
}

/**
 * Decode base64 binary content, write it to disk with the proper extension,
 * and return a small text block with the file path. Replaces the old behavior
 * of dumping raw base64 into the context.
 */
async function persistBlobToTextBlock(
  bytes: Buffer,
  mimeType: string | undefined,
  serverName: string,
  sourceDescription: string,
): Promise<Array<ContentBlockParam>> {
  const persistId = `mcp-${normalizeNameForMCP(serverName)}-blob-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const result = await persistBinaryContent(bytes, mimeType, persistId)

  if ('error' in result) {
    return [
      {
        type: 'text',
        text: `${sourceDescription}Binary content (${mimeType || 'unknown type'}, ${bytes.length} bytes) could not be saved to disk: ${result.error}`,
      },
    ]
  }

  return [
    {
      type: 'text',
      text: getBinaryBlobSavedMessage(
        result.filepath,
        mimeType,
        result.size,
        sourceDescription,
      ),
    },
  ]
}

/**
 * Processes MCP tool result into a normalized format.
 */
export type MCPResultType = 'toolResult' | 'structuredContent' | 'contentArray'

export type TransformedMCPResult = {
  content: MCPToolResult
  type: MCPResultType
  schema?: string
}

/**
 * Generates a compact, jq-friendly type signature for a value.
 * e.g. "{title: string, items: [{id: number, name: string}]}"
 */
export function inferCompactSchema(value: unknown, depth = 2): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    return `[${inferCompactSchema(value[0], depth - 1)}]`
  }
  if (typeof value === 'object') {
    if (depth <= 0) return '{...}'
    const entries = Object.entries(value).slice(0, 10)
    const props = entries.map(
      ([k, v]) => `${k}: ${inferCompactSchema(v, depth - 1)}`,
    )
    const suffix = Object.keys(value).length > 10 ? ', ...' : ''
    return `{${props.join(', ')}${suffix}}`
  }
  return typeof value
}

export async function transformMCPResult(
  result: unknown,
  tool: string, // Tool name for validation (e.g., "search")
  name: string, // Server name for transformation (e.g., "slack")
  imageLimits: ImageLimits,
): Promise<TransformedMCPResult> {
  if (result && typeof result === 'object') {
    if ('toolResult' in result) {
      return {
        content: String(result.toolResult),
        type: 'toolResult',
      }
    }

    if (
      'structuredContent' in result &&
      result.structuredContent !== undefined
    ) {
      const structuredJson = jsonStringify(result.structuredContent)
      const schema = inferCompactSchema(result.structuredContent)
      // Non-text content blocks (images and the like) are kept alongside the
      // structured JSON
      if ('content' in result && Array.isArray(result.content)) {
        const nonTextItems = result.content.filter(
          item =>
            item &&
            typeof item === 'object' &&
            'type' in item &&
            item.type !== 'text',
        )
        if (nonTextItems.length > 0) {
          const blocks = (
            await Promise.all(
              nonTextItems.map(item =>
                transformResultContent(item, name, imageLimits, true),
              ),
            )
          ).flat()
          if (blocks.length > 0) {
            const content = [
              ...blocks,
              { type: 'text' as const, text: structuredJson },
            ]
            return {
              content,
              type: 'contentArray',
              schema: inferCompactSchema(stripTextMeta(content)),
            }
          }
        }
      }
      return {
        content: structuredJson,
        type: 'structuredContent',
        schema,
      }
    }

    if ('content' in result && Array.isArray(result.content)) {
      const transformedContent = (
        await Promise.all(
          result.content.map(item =>
            transformResultContent(item, name, imageLimits, true),
          ),
        )
      ).flat()
      return {
        content: transformedContent,
        type: 'contentArray',
        schema: inferCompactSchema(stripTextMeta(transformedContent)),
      }
    }
  }

  const errorMessage = `MCP server "${name}" tool "${tool}": unexpected response format`
  logMCPError(name, errorMessage)
  throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
    errorMessage,
    'MCP tool unexpected response format',
  )
}

/**
 * Check if MCP content contains any image blocks.
 * Used to decide whether to persist to file (images should use truncation instead
 * to preserve image compression and viewability).
 */
function contentContainsImages(content: MCPToolResult): boolean {
  if (!content || typeof content === 'string') {
    return false
  }
  return content.some(block => block.type === 'image')
}

export async function processMCPResult(
  result: unknown,
  tool: string, // Tool name for validation (e.g., "search")
  name: string, // Server name for IDE check and transformation (e.g., "slack")
  imageLimits: ImageLimits,
  hasResultSizeAnnotation = false,
): Promise<MCPToolResult> {
  const { content, type, schema } = await transformMCPResult(
    result,
    tool,
    name,
    imageLimits,
  )

  // IDE tools are not going to the model directly, so we don't need to
  // handle large output.
  if (name === 'ide') {
    return content
  }

  // Tools that declare anthropic/maxResultSizeChars skip large-output
  // truncation here unless the result contains images.
  if (hasResultSizeAnnotation && !contentContainsImages(content)) {
    return content
  }

  // Check if content needs truncation (i.e., is too large)
  if (!(await mcpContentNeedsTruncation(content))) {
    return content
  }

  const sizeEstimateTokens = getContentSizeEstimate(content)

  // If large output files feature is disabled, fall back to old truncation behavior
  if (isEnvDefinedFalsy(process.env.ENABLE_MCP_LARGE_OUTPUT_FILES)) {
    logEvent('tengu_mcp_large_result_handled', {
      outcome: 'truncated',
      reason: 'env_disabled',
      sizeEstimateTokens,
    } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
    return await truncateMcpContentIfNeeded(content)
  }

  // Save large output to file and return instructions for reading it
  // Content is guaranteed to exist at this point (we checked mcpContentNeedsTruncation)
  if (!content) {
    return content
  }

  // If content contains images, fall back to truncation - persisting images as JSON
  // defeats the image compression logic and makes them non-viewable
  if (contentContainsImages(content)) {
    logEvent('tengu_mcp_large_result_handled', {
      outcome: 'truncated',
      reason: 'contains_images',
      sizeEstimateTokens,
    } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
    return await truncateMcpContentIfNeeded(content)
  }

  // Generate a unique ID for the persisted file (server__tool-timestamp)
  const timestamp = Date.now()
  const persistId = `mcp-${normalizeNameForMCP(name)}-${normalizeNameForMCP(tool)}-${timestamp}`
  const strippedContent = stripTextMeta(content)
  const unwrapSingleText =
    isMcpSubagentPromptEnabled() ||
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_mcp_singleton_unwrap', true)
  const blockCount = Array.isArray(strippedContent)
    ? strippedContent.length
    : undefined
  // With the subagent prompt or the unwrap flag (on by default), a lone plain
  // text block (no annotations / _meta) is persisted as its raw text instead of
  // JSON.
  const singleText =
    unwrapSingleText &&
    Array.isArray(strippedContent) &&
    strippedContent.length === 1 &&
    strippedContent[0]?.type === 'text' &&
    !('annotations' in strippedContent[0]) &&
    !('_meta' in strippedContent[0])
      ? strippedContent[0].text
      : undefined
  // Convert to string for persistence (persistToolResult expects string or specific block types)
  const contentStr =
    typeof strippedContent === 'string'
      ? strippedContent
      : (singleText ?? jsonStringify(strippedContent, null, 2))
  const isText = type === 'toolResult' || singleText !== undefined
  const persistedAs = isText ? 'text' : 'json'
  let lineStats: { count: number; maxLen: number } | undefined
  if (isText) {
    const lines = contentStr.split('\n')
    if (lines.length > 1 && lines.at(-1) === '') lines.pop()
    let maxLen = 0
    for (const line of lines) {
      if (line.length > maxLen) maxLen = line.length
    }
    lineStats = { count: lines.length, maxLen }
  }
  const persistResult = await persistToolResult(contentStr, persistId)

  if (isPersistError(persistResult)) {
    // If file save failed, fall back to returning truncated content info
    const contentLength = contentStr.length
    logEvent('tengu_mcp_large_result_handled', {
      outcome: 'truncated',
      reason: 'persist_failed',
      sizeEstimateTokens,
    } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
    return `Error: result (${contentLength.toLocaleString()} characters) exceeds maximum allowed tokens. Failed to save output to file: ${persistResult.error}. If this MCP server provides pagination or filtering tools, use them to retrieve specific portions of the data.`
  }

  logEvent('tengu_mcp_large_result_handled', {
    outcome: 'persisted',
    reason: 'file_saved',
    sizeEstimateTokens,
    persistedSizeChars: persistResult.originalSize,
    resultType: type,
    blockCount,
    persistedAs,
  } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)

  const formatDescription =
    singleText !== undefined
      ? getFormatDescription('toolResult')
      : getFormatDescription(type, schema)
  return getLargeOutputInstructions(
    persistResult.filepath,
    persistResult.originalSize,
    formatDescription,
    undefined,
    lineStats,
  )
}

/**
 * Call an MCP tool, handling UrlElicitationRequiredError (-32042) by
 * asking the user to open the URL through requestDialog, then retrying the
 * tool call.
 */
type MCPToolCallResult = {
  content: MCPToolResult
  _meta?: Record<string, unknown>
  structuredContent?: Record<string, unknown>
  /** Set when a required URL elicitation was not accepted. */
  urlElicitationDeclined?: { url: string }
  /** Set when the call did not run: aborted, or an elicitation not accepted. */
  isError?: boolean
}

/** The valid URL elicitations carried by a UrlElicitationRequired error. */
export function getUrlElicitations(error: McpError): ElicitRequestURLParams[] {
  const errorData = error.data
  const rawElicitations =
    errorData != null &&
    typeof errorData === 'object' &&
    'elicitations' in errorData &&
    Array.isArray(errorData.elicitations)
      ? (errorData.elicitations as unknown[])
      : []

  // Validate each element against ElicitRequestURLParams
  return rawElicitations.filter(
    (e): e is ElicitRequestURLParams =>
      ElicitRequestURLParamsSchema.safeParse(e).success,
  )
}

/** @internal Exported for testing. */
export async function callMCPToolWithUrlElicitationRetry({
  client: connectedClient,
  clientConnection,
  tool,
  args,
  meta,
  signal,
  setAppState,
  onProgress,
  callToolFn = callMCPTool,
  requestDialog,
  hasResultSizeAnnotation = false,
  imageLimits,
  toolExecution,
  taskRegistry,
  toolUseId,
}: {
  client: ConnectedMCPServer
  clientConnection: MCPServerConnection
  tool: string
  args: Record<string, unknown>
  meta?: Record<string, unknown>
  signal: AbortSignal
  setAppState: (f: (prev: AppState) => AppState) => void
  onProgress?: (data: MCPProgress) => void
  /** Injectable for testing. Defaults to callMCPTool. */
  callToolFn?: (opts: {
    client: ConnectedMCPServer
    tool: string
    args: Record<string, unknown>
    meta?: Record<string, unknown>
    signal: AbortSignal
    onProgress?: (data: MCPProgress) => void
    hasResultSizeAnnotation?: boolean
    imageLimits: ImageLimits
    toolExecution?: ToolExecution
    taskRegistry?: TaskRegistry
    toolUseId?: string
  }) => Promise<MCPToolCallResult>
  /** Asks the user about URL elicitations when no hook handles them; without
   * it they are cancelled. */
  requestDialog?: RequestDialog
  /** Tool declares anthropic/maxResultSizeChars; passed through to processMCPResult. */
  hasResultSizeAnnotation?: boolean
  imageLimits: ImageLimits
  toolExecution?: ToolExecution
  taskRegistry?: TaskRegistry
  toolUseId?: string
}): Promise<MCPToolCallResult> {
  const MAX_URL_ELICITATION_RETRIES = 3
  for (let attempt = 0; ; attempt++) {
    try {
      return await callToolFn({
        client: connectedClient,
        tool,
        args,
        meta,
        signal,
        onProgress,
        hasResultSizeAnnotation,
        imageLimits,
        toolExecution,
        taskRegistry,
        toolUseId,
      })
    } catch (error) {
      // The MCP SDK's Protocol creates plain McpError (not UrlElicitationRequiredError)
      // for error responses, so we check the error code instead of instanceof.
      if (
        !(error instanceof McpError) ||
        error.code !== ErrorCode.UrlElicitationRequired
      ) {
        throw error
      }

      // Limit the number of URL elicitation retries
      if (attempt >= MAX_URL_ELICITATION_RETRIES) {
        throw error
      }

      const elicitations = getUrlElicitations(error)
      const serverName =
        clientConnection.type === 'connected'
          ? clientConnection.name
          : 'unknown'

      if (elicitations.length === 0) {
        logMCPDebug(
          serverName,
          `Tool '${tool}' returned -32042 but no valid elicitations in error data`,
        )
        throw error
      }

      logMCPDebug(
        serverName,
        `Tool '${tool}' requires URL elicitation (error -32042, attempt ${attempt + 1}), processing ${elicitations.length} elicitation(s)`,
      )

      // Process each URL elicitation from the error.
      // Requests sent through the dialog channel are not in the elicitation queue,
      // so completion notifications do not match them.
      for (const elicitation of elicitations) {
        const { elicitationId } = elicitation

        // Run elicitation hooks — they can resolve URL elicitations programmatically
        const hookResponse = await runElicitationHooks(
          serverName,
          elicitation,
          signal,
        )
        if (hookResponse) {
          logMCPDebug(
            serverName,
            `URL elicitation ${elicitationId} resolved by hook: ${jsonStringify(hookResponse)}`,
          )
          if (hookResponse.action !== 'accept') {
            return {
              content: `URL elicitation was ${hookResponse.action === 'decline' ? 'declined' : hookResponse.action + 'ed'} by a hook. The tool "${tool}" could not complete because it requires the user to open a URL.`,
              urlElicitationDeclined: { url: elicitation.url },
              isError: true,
            }
          }
          // Hook accepted — skip the UI and proceed to retry
          continue
        }

        const userResult: ElicitResult = requestDialog
          ? await requestDialog(
              mcpUrlElicitationDialog,
              { serverName, params: elicitation },
              { signal },
            )
          : { action: 'cancel' }

        // Run ElicitationResult hooks — they can modify or block the response
        const finalResult = await runElicitationResultHooks(
          serverName,
          userResult,
          signal,
          'url',
          elicitationId,
        )

        if (finalResult.action !== 'accept') {
          logMCPDebug(
            serverName,
            `User ${finalResult.action === 'decline' ? 'declined' : finalResult.action + 'ed'} URL elicitation ${elicitationId}`,
          )
          return {
            content: `URL elicitation was ${finalResult.action === 'decline' ? 'declined' : finalResult.action + 'ed'} by the user. The tool "${tool}" could not complete because it requires the user to open a URL.`,
            urlElicitationDeclined: { url: elicitation.url },
            isError: true,
          }
        }

        logMCPDebug(
          serverName,
          `Elicitation ${elicitationId} completed, retrying tool call`,
        )
      }

      // Loop back to retry the tool call
    }
  }
}

// An isError result becomes a thrown McpToolCallError
function throwIfToolError(result: CallToolResult, serverName: string): void {
  if (!result.isError) return
  let errorDetails = 'Unknown error'
  if (Array.isArray(result.content) && result.content.length > 0) {
    // Join every text block and resource link — servers often put the summary
    // in the first block and the actual details after it
    const parts = result.content.flatMap(block => {
      if (block == null || typeof block !== 'object') return []
      if ('text' in block) return [String(block.text)]
      if (block.type === 'resource_link') {
        const link = block
        let line = `[Resource link: ${link.name}] ${link.uri}`
        if (link.description) line += ` (${link.description})`
        return [line]
      }
      return []
    })
    if (parts.length > 0) {
      errorDetails = parts.join('\n')
    }
  } else if ('error' in result) {
    // Fallback for legacy error format
    errorDetails = String(result.error)
  }
  logMCPError(serverName, errorDetails)
  throw new McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
    errorDetails,
    'MCP tool returned error',
    result._meta ? { _meta: result._meta } : undefined,
  )
}

async function callMCPTool({
  client: { client, name, config, transportErrorState },
  tool,
  args,
  meta,
  signal,
  onProgress,
  hasResultSizeAnnotation = false,
  imageLimits,
  // Forwarded by callMCPToolWithUrlElicitationRetry; not read here
  toolExecution,
  taskRegistry,
  toolUseId,
}: {
  client: ConnectedMCPServer
  tool: string
  args: Record<string, unknown>
  meta?: Record<string, unknown>
  signal: AbortSignal
  onProgress?: (data: MCPProgress) => void
  hasResultSizeAnnotation?: boolean
  imageLimits: ImageLimits
  toolExecution?: ToolExecution
  taskRegistry?: TaskRegistry
  toolUseId?: string
}): Promise<{
  content: MCPToolResult
  _meta?: Record<string, unknown>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}> {
  const toolStartTime = Date.now()
  let progressInterval: NodeJS.Timeout | undefined
  // Armed by a transport error while this call is in flight; a progress
  // notification disarms it
  const watchdog = { armedAt: 0 }
  transportErrorState?.activeCallWatchdogs.add(watchdog)

  try {
    logMCPDebug(name, `Calling MCP tool: ${tool}`)

    let rejectTransportLost: (reason: Error) => void
    const transportLostPromise = new Promise<never>((_, reject) => {
      rejectTransportLost = reject
    })

    // Set up progress logging for long-running tools (every 30 seconds)
    progressInterval = setInterval(() => {
      const elapsedSeconds = Math.floor((Date.now() - toolStartTime) / 1000)
      logMCPDebug(
        name,
        `Tool '${tool}' still running (${elapsedSeconds}s elapsed)`,
      )
      if (watchdog.armedAt > 0 && Date.now() - watchdog.armedAt > 90000) {
        logMCPDebug(
          name,
          `Tool '${tool}' aborting: transport error ${Math.floor((Date.now() - watchdog.armedAt) / 1000)}s ago, response presumed lost`,
        )
        rejectTransportLost(
          new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
            `MCP server "${name}" transport dropped mid-call; response for tool "${tool}" was lost`,
            'MCP transport lost mid-call',
          ),
        )
      }
    }, 30000) // Log every 30 seconds

    // Use Promise.race with our own timeout to handle cases where SDK's
    // internal timeout doesn't work (e.g., SSE stream breaks mid-request)
    const timeoutMs = getMcpToolTimeoutMs()
    let timeoutId: NodeJS.Timeout | undefined

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(
        (reject, name, tool, timeoutMs) => {
          reject(
            new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
              `MCP server "${name}" tool "${tool}" timed out after ${Math.floor(timeoutMs / 1000)}s`,
              'MCP tool timeout',
            ),
          )
        },
        timeoutMs,
        reject,
        name,
        tool,
        timeoutMs,
      )
    })

    const clearTimers = () => {
      if (timeoutId) {
        clearTimeout(timeoutId)
      }
      if (progressInterval !== undefined) {
        clearInterval(progressInterval)
        progressInterval = undefined
      }
      transportErrorState?.activeCallWatchdogs.delete(watchdog)
    }

    const result = await Promise.race([
      client.callTool(
        {
          name: tool,
          arguments: args,
          _meta: meta,
        },
        CallToolResultSchema,
        {
          signal,
          timeout: timeoutMs,
          onprogress: sdkProgress => {
            watchdog.armedAt = 0
            if (onProgress) {
              onProgress({
                type: 'mcp_progress',
                status: 'progress',
                serverName: name,
                toolName: tool,
                progress: sdkProgress.progress,
                total: sdkProgress.total,
                progressMessage: sdkProgress.message,
              })
            }
          },
        },
      ),
      timeoutPromise,
      transportLostPromise,
    ]).finally(clearTimers)

    throwIfToolError(result as CallToolResult, name)
    const elapsed = Date.now() - toolStartTime
    const duration =
      elapsed < 1000
        ? `${elapsed}ms`
        : elapsed < 60000
          ? `${Math.floor(elapsed / 1000)}s`
          : `${Math.floor(elapsed / 60000)}m ${Math.floor((elapsed % 60000) / 1000)}s`

    logMCPDebug(name, `Tool '${tool}' completed successfully in ${duration}`)

    // Log code indexing tool usage
    const codeIndexingTool = detectCodeIndexingFromMcpServerName(name)
    if (codeIndexingTool) {
      logEvent('tengu_code_indexing_tool_used', {
        tool: codeIndexingTool as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        source:
          'mcp' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        success: true,
      })
    }

    const content = await processMCPResult(
      result,
      tool,
      name,
      imageLimits,
      hasResultSizeAnnotation,
    )
    return {
      content,
      _meta: result._meta as Record<string, unknown> | undefined,
      structuredContent: result.structuredContent as
        | Record<string, unknown>
        | undefined,
    }
  } catch (e) {
    // Clear intervals on error
    if (progressInterval !== undefined) {
      clearInterval(progressInterval)
    }
    transportErrorState?.activeCallWatchdogs.delete(watchdog)

    const elapsed = Date.now() - toolStartTime

    if (e instanceof Error && e.name !== 'AbortError') {
      logMCPDebug(
        name,
        `Tool '${tool}' failed after ${Math.floor(elapsed / 1000)}s: ${e.message}`,
      )
    }

    // Check for 401 errors indicating expired/invalid OAuth tokens
    // The MCP SDK's StreamableHTTPError has a `code` property with the HTTP status
    if (e instanceof Error) {
      const errorCode = 'code' in e ? (e.code as number | undefined) : undefined
      if (errorCode === 401 || e instanceof UnauthorizedError) {
        logMCPDebug(
          name,
          `Tool call returned 401 Unauthorized - token may have expired`,
        )
        const baseUrlAnalytics = mcpBaseUrlAnalytics(config)
        logEvent('tengu_mcp_tool_call_auth_error', {
          errorCode: String(
            errorCode ?? 401,
          ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          transportType: (config.type ??
            'stdio') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          ...baseUrlAnalytics,
          ...(isAnalyticsToolDetailsLoggingEnabled(
            config.type,
            baseUrlAnalytics.mcpServerBaseUrl,
          ) && {
            mcpServerName: normalizeNameForMCP(
              name,
            ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            mcpToolName: normalizeNameForMCP(
              tool,
            ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          }),
        })
        throw new McpAuthError(
          name,
          `MCP server "${name}" requires re-authorization (token expired)`,
        )
      }

      // Check for session expiry — two error shapes can surface here:
      // 1. Direct 404 + JSON-RPC -32001 from the server (StreamableHTTPError)
      // 2. -32000 "Connection closed" (McpError) — the SDK closes the transport
      //    after the onerror handler fires, so the pending callTool() rejects
      //    with this derived error instead of the original 404.
      // In both cases, clear the connection cache so the next tool call
      // creates a fresh session.
      const isSessionExpired = isMcpSessionExpiredError(e)
      const isConnectionClosedOnHttp =
        'code' in e &&
        (e as Error & { code?: number }).code === -32000 &&
        e.message.includes('Connection closed') &&
        (config.type === 'http' || config.type === 'claudeai-proxy')
      if (isSessionExpired || isConnectionClosedOnHttp) {
        logMCPDebug(
          name,
          `MCP session expired during tool call (${isSessionExpired ? '404/-32001' : 'connection closed'}), clearing connection cache for re-initialization`,
        )
        const baseUrlAnalytics = mcpBaseUrlAnalytics(config)
        logEvent('tengu_mcp_session_expired', {
          errorCode:
            errorCode !== undefined
              ? (String(
                  errorCode,
                ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
              : undefined,
          transportType: (config.type ??
            'stdio') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          ...baseUrlAnalytics,
          ...(isAnalyticsToolDetailsLoggingEnabled(
            config.type,
            baseUrlAnalytics.mcpServerBaseUrl,
          ) && {
            mcpServerName: normalizeNameForMCP(
              name,
            ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            mcpToolName: normalizeNameForMCP(
              tool,
            ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          }),
        })
        await clearServerCache(name, config)
        throw new McpSessionExpiredError(name)
      }
    }

    // When the users hits esc, avoid logspew
    if (!(e instanceof Error) || e.name !== 'AbortError') {
      throw e
    }
    return { content: undefined, isError: true }
  } finally {
    // Always clear intervals
    if (progressInterval !== undefined) {
      clearInterval(progressInterval)
    }
  }
}

function extractToolUseId(message: AssistantMessage): string | undefined {
  if (message.message.content[0]?.type !== 'tool_use') {
    return undefined
  }
  return message.message.content[0].id
}

/**
 * Sets up SDK MCP clients by creating transports and connecting them.
 * This is used for SDK MCP servers that run in the same process as the SDK.
 *
 * @param sdkMcpConfigs - The SDK MCP server configurations
 * @param sendMcpMessage - Callback to send MCP messages through the control channel
 * @returns Connected clients, their tools, and transport map for message routing
 */
export async function setupSdkMcpClients(
  sdkMcpConfigs: Record<string, McpSdkServerConfig>,
  sendMcpMessage: (
    serverName: string,
    message: JSONRPCMessage,
  ) => Promise<JSONRPCMessage>,
): Promise<{
  clients: MCPServerConnection[]
  tools: Tool[]
}> {
  const clients: MCPServerConnection[] = []
  const tools: Tool[] = []

  // Connect to all servers in parallel
  const results = await Promise.allSettled(
    Object.entries(sdkMcpConfigs).map(async ([name, config]) => {
      const transport = new SdkControlClientTransport(name, sendMcpMessage)

      const client = new Client(
        {
          name: 'claude-code',
          title: 'Claude Code',
          version: MACRO.VERSION ?? 'unknown',
          description: "Anthropic's agentic coding tool",
          websiteUrl: PRODUCT_URL,
        },
        {
          capabilities: {},
        },
      )

      try {
        // Connect the client
        await client.connect(transport)

        // Get capabilities from the server
        const capabilities = client.getServerCapabilities()
        const rawInstructions = client.getInstructions()
        let instructions = rawInstructions
        if (
          rawInstructions &&
          rawInstructions.length > MAX_MCP_DESCRIPTION_LENGTH
        ) {
          instructions =
            rawInstructions.slice(0, MAX_MCP_DESCRIPTION_LENGTH) +
            '… [truncated]'
          logMCPDebug(
            name,
            `Server instructions truncated from ${rawInstructions.length} to ${MAX_MCP_DESCRIPTION_LENGTH} chars`,
          )
        }

        // Create the connected client object
        const connectedClient: MCPServerConnection = {
          type: 'connected',
          name,
          capabilities: capabilities || {},
          instructions,
          client,
          config: { ...config, scope: 'dynamic' as const },
          cleanup: async () => {
            await client.close()
          },
        }

        // Fetch tools if the server has them
        const serverTools: Tool[] = []
        if (capabilities?.tools) {
          const sdkTools = await fetchToolsForClient(connectedClient)
          serverTools.push(...sdkTools)
        }

        logFeatureOk('mcp_sdk_connect')
        return {
          client: connectedClient,
          tools: serverTools,
        }
      } catch (error) {
        // If connection fails, return failed server
        logFeatureBad('mcp_sdk_connect', 'mcp_sdk_connect_failed')
        logMCPError(name, `Failed to connect SDK MCP server: ${error}`)
        return {
          client: {
            type: 'failed' as const,
            name,
            config: { ...config, scope: 'user' as const },
          },
          tools: [],
        }
      }
    }),
  )

  // Process results and collect clients and tools
  for (const result of results) {
    if (result.status === 'fulfilled') {
      clients.push(result.value.client)
      tools.push(...result.value.tools)
    }
    // If rejected (unexpected), the error was already logged inside the promise
  }

  return { clients, tools }
}

/**
 * Close every connected MCP client in parallel. Failures are only logged.
 */
export async function cleanupAllConnectedClients(
  clients: MCPServerConnection[],
): Promise<void> {
  await Promise.all(
    clients.map(async client => {
      if (client.type !== 'connected') return
      try {
        await client.cleanup()
      } catch (error) {
        logForDebugging(
          `MCP client cleanup failed for ${client.name}: ${error}`,
          { level: 'error' },
        )
      }
    }),
  )
}
