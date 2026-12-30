import type { Command } from '../../../commands.js'
import type {
  FailedMCPServer,
  MCPServerConnection,
  ServerResource,
} from '../../../services/mcp/types.js'
import type { Tool } from '../../../Tool.js'

export interface ReconnectResult {
  message: string
  success: boolean
}

/**
 * Why a connection failed, for the reconnect messages: the HTTP status or
 * timeout followed by the server URL, else the client's error text.
 */
export function getConnectionFailureDetail(client: FailedMCPServer): string {
  const url = 'url' in client.config ? client.config.url : null
  const code = client.errorCode
  if (code === 'INVALID_CONFIG') return client.error ?? code
  if (code) {
    const status = Number(code)
    const reason =
      code === '23'
        ? 'request timed out'
        : Number.isInteger(status) && status >= 100 && status <= 599
          ? `HTTP ${code}`
          : code
    return url ? `${reason} at ${url}` : reason
  }
  return client.error ?? ''
}

/**
 * Handles the result of a reconnect attempt and returns an appropriate user message
 */
export function handleReconnectResult(
  result: {
    client: MCPServerConnection
    tools: Tool[]
    commands: Command[]
    resources?: ServerResource[]
  },
  serverName: string,
  opts?: { hasHeadersHelper?: boolean },
): ReconnectResult {
  switch (result.client.type) {
    case 'connected':
      if (result.client.toolsListError) {
        return {
          message: `Reconnected to ${serverName}, but fetching tools failed: ${result.client.toolsListError}`,
          success: false,
        }
      }
      return {
        message: `Reconnected to ${serverName}.`,
        success: true,
      }

    case 'needs-auth':
      return {
        message: opts?.hasHeadersHelper
          ? `${serverName} requires authentication. Use 'Authenticate' if the upstream server uses OAuth, or check the headersHelper script and use 'Reconnect'.`
          : `${serverName} requires authentication. Use the 'Authenticate' option.`,
        success: false,
      }

    case 'failed': {
      const detail = getConnectionFailureDetail(result.client)
      return {
        message: detail
          ? `Failed to reconnect to ${serverName}: ${detail}`
          : `Failed to reconnect to ${serverName}.`,
        success: false,
      }
    }

    default:
      return {
        message: `Unknown result when reconnecting to ${serverName}.`,
        success: false,
      }
  }
}

/**
 * Handles errors from reconnect attempts
 */
export function handleReconnectError(
  error: unknown,
  serverName: string,
): string {
  const errorMessage = error instanceof Error ? error.message : String(error)
  return `Error reconnecting to ${serverName}: ${errorMessage}`
}
