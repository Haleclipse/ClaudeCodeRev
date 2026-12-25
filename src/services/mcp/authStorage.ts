// Stored MCP OAuth credentials: the per-server key and checks on the stored
// entry that need nothing else from the OAuth flow.
import { createHash } from 'crypto'
import { getSecureStorage } from '../../utils/secureStorage/index.js'
import type { SecureStorageData } from '../../utils/secureStorage/types.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import type { McpHTTPServerConfig, McpSSEServerConfig } from './types.js'
import { isXaaEnabled } from './xaaIdpLogin.js'

export function readMcpOAuthTokens(): SecureStorageData['mcpOAuth'] {
  return getSecureStorage().read()?.mcpOAuth
}

/**
 * Generates a unique key for server credentials based on both name and config hash
 * This prevents credentials from being reused across different servers
 * with the same name or different configurations
 */
export function getServerKey(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
): string {
  const configJson = jsonStringify({
    type: serverConfig.type,
    url: serverConfig.url,
    headers: serverConfig.headers || {},
  })

  const hash = createHash('sha256')
    .update(configJson)
    .digest('hex')
    .substring(0, 16)

  return `${serverName}|${hash}`
}

/**
 * True when we have probed this server before (OAuth discovery state is
 * stored and found authorization server metadata) but hold no credentials
 * to try. A connection attempt in this
 * state is guaranteed to 401 — the only way out is the user running
 * /mcp to authenticate.
 *
 * `mcpOAuth` is the stored table when the caller has already read it.
 */
export function hasMcpDiscoveryButNoToken(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  mcpOAuth?: SecureStorageData['mcpOAuth'],
): boolean {
  // XAA servers can silently re-auth via cached id_token even without an
  // access/refresh token — tokens() fires the xaaRefresh path. Skipping the
  // connection here would make that auto-auth branch unreachable after
  // invalidateCredentials('tokens') clears the stored tokens.
  if (isXaaEnabled() && serverConfig.oauth?.xaa) {
    return false
  }
  // Servers with a headersHelper or static headers are never skipped
  if (
    serverConfig.headersHelper ||
    (serverConfig.headers && Object.keys(serverConfig.headers).length > 0)
  ) {
    return false
  }
  const entry = (mcpOAuth ?? readMcpOAuthTokens())?.[
    getServerKey(serverName, serverConfig)
  ]
  return (
    entry !== undefined &&
    !entry.accessToken &&
    !entry.refreshToken &&
    entry.discoveryState?.oauthMetadataFound === true
  )
}

/**
 * True when the stored access token has expired and there is no refresh token
 * to renew it. Never true for XAA servers or servers with a headersHelper or
 * static headers.
 */
export function hasExpiredUnrefreshableToken(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  mcpOAuth?: SecureStorageData['mcpOAuth'],
): boolean {
  if (isXaaEnabled() && serverConfig.oauth?.xaa) return false
  if (
    serverConfig.headersHelper ||
    (serverConfig.headers && Object.keys(serverConfig.headers).length > 0)
  ) {
    return false
  }
  const entry = (mcpOAuth ?? readMcpOAuthTokens())?.[
    getServerKey(serverName, serverConfig)
  ]
  return (
    entry !== undefined &&
    !!entry.accessToken &&
    !entry.refreshToken &&
    entry.expiresAt !== undefined &&
    entry.expiresAt < Date.now()
  )
}
