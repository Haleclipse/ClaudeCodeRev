import reject from 'lodash-es/reject.js'
import { z } from 'zod/v4'
import { getIsRemoteMode } from '../../bootstrap/state.js'
import {
  AuthenticationCancelledError,
  getOAuthCallbackSubmitter,
  getPendingOAuthFlow,
  performMCPOAuthFlow,
  registerPendingOAuthFlow,
} from '../../services/mcp/auth.js'
import {
  clearMcpAuthCache,
  reconnectMcpServerImpl,
} from '../../services/mcp/client.js'
import {
  buildMcpToolName,
  getMcpPrefix,
} from '../../services/mcp/mcpStringUtils.js'
import type {
  McpHTTPServerConfig,
  McpSSEServerConfig,
  ScopedMcpServerConfig,
} from '../../services/mcp/types.js'
import type { Tool } from '../../Tool.js'
import { env } from '../../utils/env.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { errorMessage } from '../../utils/errors.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { logMCPDebug, logMCPError } from '../../utils/log.js'
import type { PermissionDecision } from '../../utils/permissions/PermissionResult.js'

const inputSchema = lazySchema(() => z.object({}))
type InputSchema = ReturnType<typeof inputSchema>

const completeAuthInputSchema = lazySchema(() =>
  z.object({
    callback_url: z
      .string()
      .describe(
        'The full callback URL from the browser address bar after authorizing, e.g. http://localhost:<port>/callback?code=...&state=...',
      ),
  }),
)
type CompleteAuthInputSchema = ReturnType<typeof completeAuthInputSchema>

export type McpAuthOutput = {
  status: 'auth_url' | 'unsupported' | 'error' | 'success'
  message: string
  authUrl?: string
}

/** SSH, CLAUDE_CODE_REMOTE, or remote mode. */
function isRemoteSession(): boolean {
  return (
    env.isSSH() ||
    isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) ||
    getIsRemoteMode()
  )
}

function getConfigUrl(config: ScopedMcpServerConfig): string | undefined {
  if ('url' in config) return config.url
  return undefined
}

/** The authorization URL's redirect_uri, or a localhost placeholder. */
function getRedirectUri(authUrl: string): string {
  try {
    const redirectUri = new URL(authUrl).searchParams.get('redirect_uri')
    if (redirectUri) return redirectUri
  } catch {
    // fall through to the placeholder
  }
  return 'http://localhost:<port>/callback'
}

/**
 * Creates a pseudo-tool for an MCP server that is installed but not
 * authenticated. Surfaced in place of the server's real tools so the model
 * knows the server exists and can start the OAuth flow on the user's behalf.
 *
 * When called, starts performMCPOAuthFlow with skipBrowserOpen and returns
 * the authorization URL. The OAuth callback completes in the background;
 * once it fires, reconnectMcpServerImpl runs and the server's real tools
 * are swapped into appState.mcp.tools via the existing prefix-based
 * replacement (useManageMCPConnections.updateServer wipes anything matching
 * mcp__<server>__*, so this pseudo-tool is removed automatically).
 */
export function createMcpAuthTool(
  serverName: string,
  config: ScopedMcpServerConfig,
): Tool<InputSchema, McpAuthOutput> {
  const url = getConfigUrl(config)
  const transport = config.type ?? 'stdio'
  const location = url ? `${transport} at ${url}` : transport

  const description =
    `The \`${serverName}\` MCP server (${location}) is installed but requires authentication. ` +
    `Call this tool to start the OAuth flow — you'll receive an authorization URL to share with the user. ` +
    `Once the user completes authorization in their browser, the server's real tools will become available automatically.`

  return {
    name: buildMcpToolName(serverName, 'authenticate'),
    isMcp: true,
    mcpInfo: { serverName, toolName: 'authenticate' },
    isEnabled: () => true,
    isConcurrencySafe: () => false,
    isReadOnly: () => false,
    toAutoClassifierInput: () => serverName,
    userFacingName: () => `${serverName} - authenticate (MCP)`,
    maxResultSizeChars: 10_000,
    renderToolUseMessage: () => `Authenticate ${serverName} MCP server`,
    async description() {
      return description
    },
    async prompt() {
      return description
    },
    get inputSchema(): InputSchema {
      return inputSchema()
    },
    async checkPermissions(input): Promise<PermissionDecision> {
      return { behavior: 'allow', updatedInput: input }
    },
    async call(_input, context) {
      // claude.ai connectors use a separate auth flow (handleClaudeAIAuth in
      // MCPRemoteServerMenu) that we don't invoke programmatically here —
      // just point the user at /mcp.
      if (config.type === 'claudeai-proxy') {
        return {
          data: {
            status: 'unsupported' as const,
            message: `This is a claude.ai MCP connector. Ask the user to run /mcp and select "${serverName}" to authenticate.`,
          },
        }
      }

      // performMCPOAuthFlow only accepts sse/http. needs-auth state is only
      // set on HTTP 401 (UnauthorizedError) so other transports shouldn't
      // reach here, but be defensive.
      if (config.type !== 'sse' && config.type !== 'http') {
        return {
          data: {
            status: 'unsupported' as const,
            message: `Server "${serverName}" uses ${transport} transport which does not support OAuth from this tool. Ask the user to run /mcp and authenticate manually.`,
          },
        }
      }

      const sseOrHttpConfig = config as (
        | McpSSEServerConfig
        | McpHTTPServerConfig
      ) & { scope: ScopedMcpServerConfig['scope'] }

      // Mirror cli/print.ts mcp_authenticate: start the flow, capture the
      // URL via onAuthorizationUrl, return it immediately. The flow's
      // Promise resolves later when the browser callback fires.
      let resolveAuthUrl: ((url: string) => void) | undefined
      const authUrlPromise = new Promise<string>(resolve => {
        resolveAuthUrl = resolve
      })

      const { setAppState } = context

      const oauthPromise = performMCPOAuthFlow(
        serverName,
        sseOrHttpConfig,
        u => resolveAuthUrl?.(u),
        undefined,
        { skipBrowserOpen: true },
      )
      // complete_authentication waits on this promise after submitting the
      // pasted callback URL.
      registerPendingOAuthFlow(serverName, oauthPromise)

      // Background continuation: once OAuth completes, reconnect and swap
      // the real tools into appState. Prefix-based replacement removes this
      // pseudo-tool since it shares the mcp__<server>__ prefix.
      void oauthPromise
        .then(async () => {
          clearMcpAuthCache()
          const result = await reconnectMcpServerImpl(serverName, config)
          const prefix = getMcpPrefix(serverName)
          setAppState(prev => ({
            ...prev,
            mcp: {
              ...prev.mcp,
              clients: prev.mcp.clients.map(c =>
                c.name === serverName ? result.client : c,
              ),
              tools: [
                ...reject(prev.mcp.tools, t => t.name?.startsWith(prefix)),
                ...result.tools,
              ],
              commands: [
                ...reject(prev.mcp.commands, c => c.name?.startsWith(prefix)),
                ...result.commands,
              ],
              resources: result.resources
                ? { ...prev.mcp.resources, [serverName]: result.resources }
                : prev.mcp.resources,
            },
          }))
          logMCPDebug(
            serverName,
            `OAuth complete, reconnected with ${result.tools.length} tool(s)`,
          )
        })
        .catch(err => {
          logMCPError(
            serverName,
            `OAuth flow failed after tool-triggered start: ${errorMessage(err)}`,
          )
        })

      try {
        // Race: get the URL, or the flow completes without needing one
        // (e.g. XAA with cached IdP token — silent auth).
        const authUrl = await Promise.race([
          authUrlPromise,
          oauthPromise.then(() => null as string | null),
        ])

        if (authUrl) {
          const completeToolName = buildMcpToolName(
            serverName,
            'complete_authentication',
          )
          const redirectUri = getRedirectUri(authUrl)
          const pasteHint = isRemoteSession()
            ? `\n\nThis session is remote, so after authorizing the browser will try to load \`${redirectUri}?code=...\` and show a connection error — that's expected. Ask the user to copy the full URL from the browser's address bar and paste it into chat, then call \`${completeToolName}\` with that URL as \`callback_url\`.`
            : `\n\nIf the browser shows a connection error on the redirect page, ask the user to paste the full URL from the address bar and call \`${completeToolName}\` with it.`
          return {
            data: {
              status: 'auth_url' as const,
              authUrl,
              message: `Ask the user to open this URL in their browser to authorize the ${serverName} MCP server:\n\n${authUrl}\n\nOnce they complete the flow, the server's tools will become available automatically.${pasteHint}`,
            },
          }
        }

        return {
          data: {
            status: 'auth_url' as const,
            message: `Authentication completed silently for ${serverName}. The server's tools should now be available.`,
          },
        }
      } catch (err) {
        return {
          data: {
            status: 'error' as const,
            message: `Failed to start OAuth flow for ${serverName}: ${errorMessage(err)}. Ask the user to run /mcp and authenticate manually.`,
          },
        }
      }
    },
    mapToolResultToToolResultBlockParam(data, toolUseID) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: data.message,
      }
    },
  } satisfies Tool<InputSchema, McpAuthOutput>
}

/**
 * Creates the companion pseudo-tool for a needs-auth MCP server: the model
 * passes the browser's callback URL (pasted by the user) to finish the OAuth
 * flow started by the server's authenticate tool, e.g. when the localhost
 * redirect page fails to load in a remote session.
 */
export function createMcpCompleteAuthTool(
  serverName: string,
): Tool<CompleteAuthInputSchema, McpAuthOutput> {
  const authToolName = buildMcpToolName(serverName, 'authenticate')
  const description =
    `Complete an in-progress OAuth flow for the \`${serverName}\` MCP server by submitting the callback URL. Call \`${authToolName}\` first to start the flow and get the authorization URL. ` +
    `After the user authorizes in their browser, the browser is redirected to a \`http://localhost:<port>/callback?code=...&state=...\` URL — ` +
    `on remote sessions that page fails to load, but the URL in the address bar is still valid. Pass that full URL here as \`callback_url\`.`

  return {
    name: buildMcpToolName(serverName, 'complete_authentication'),
    isMcp: true,
    mcpInfo: { serverName, toolName: 'complete_authentication' },
    isEnabled: () => true,
    isConcurrencySafe: () => false,
    isReadOnly: () => false,
    toAutoClassifierInput: () => serverName,
    userFacingName: () => `${serverName} - complete authentication (MCP)`,
    maxResultSizeChars: 10_000,
    renderToolUseMessage: () =>
      `Complete authentication for ${serverName} MCP server`,
    async description() {
      return description
    },
    async prompt() {
      return description
    },
    get inputSchema(): CompleteAuthInputSchema {
      return completeAuthInputSchema()
    },
    async checkPermissions(input): Promise<PermissionDecision> {
      return { behavior: 'allow', updatedInput: input }
    },
    async call(input) {
      const { callback_url } = input
      const submitCallback = getOAuthCallbackSubmitter(serverName)
      if (!submitCallback) {
        return {
          data: {
            status: 'error' as const,
            message: `No OAuth flow is in progress for ${serverName}. Call \`${authToolName}\` first, then retry with the callback URL.`,
          },
        }
      }

      let hasAuthResponse = false
      try {
        const url = new URL(callback_url)
        hasAuthResponse =
          url.searchParams.has('code') || url.searchParams.has('error')
      } catch {
        // not a URL; reported below
      }
      if (!hasAuthResponse) {
        return {
          data: {
            status: 'error' as const,
            message:
              "Invalid callback URL: missing authorization code. Ask the user to paste the full redirect URL from their browser's address bar, including the `?code=...&state=...` query string.",
          },
        }
      }

      const flow = getPendingOAuthFlow(serverName)
      submitCallback(callback_url)
      try {
        await flow
        return {
          data: {
            status: 'success' as const,
            message: `Authentication complete for ${serverName}. The server's tools should now be available.`,
          },
        }
      } catch (err) {
        if (err instanceof AuthenticationCancelledError) {
          return {
            data: {
              status: 'error' as const,
              message: `The OAuth flow for ${serverName} was cancelled (a newer attempt may have superseded it). Call \`${authToolName}\` again to restart.`,
            },
          }
        }
        return {
          data: {
            status: 'error' as const,
            message: `Authentication failed for ${serverName}: ${errorMessage(err)}`,
          },
        }
      }
    },
    mapToolResultToToolResultBlockParam(data, toolUseID) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: data.message,
      }
    },
  } satisfies Tool<CompleteAuthInputSchema, McpAuthOutput>
}
