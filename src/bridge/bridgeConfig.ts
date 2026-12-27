/**
 * Shared bridge auth/URL resolution. Consolidates the ant-only
 * CLAUDE_BRIDGE_* dev overrides that were previously copy-pasted across
 * a dozen files — inboundAttachments, BriefTool/upload, bridgeMain,
 * initReplBridge, remoteBridgeCore, daemon workers, /rename,
 * /remote-control.
 *
 * Two layers: *Override() returns the ant-only env var (or undefined);
 * the non-Override versions fall through to the real OAuth store/config.
 * Callers that compose with a different auth source (e.g. daemon workers
 * using IPC auth) use the Override getters directly.
 */

import { hostname } from 'os'
import { getOauthConfig } from '../constants/oauth.js'
import { getClaudeAIOAuthTokens, isClaudeAISubscriber } from '../utils/auth.js'
import { isFirstPartyProvider } from '../utils/model/providers.js'

/** Ant-only dev override: CLAUDE_BRIDGE_OAUTH_TOKEN, else undefined. */
export function getBridgeTokenOverride(): string | undefined {
  return (
    (process.env.USER_TYPE === 'ant' &&
      process.env.CLAUDE_BRIDGE_OAUTH_TOKEN) ||
    undefined
  )
}

/** Ant-only dev override: CLAUDE_BRIDGE_BASE_URL, else undefined. */
export function getBridgeBaseUrlOverride(): string | undefined {
  return (
    (process.env.USER_TYPE === 'ant' && process.env.CLAUDE_BRIDGE_BASE_URL) ||
    undefined
  )
}

/**
 * Access token for bridge API calls: dev override first, then the OAuth
 * keychain, which is read only for a claude.ai subscriber on the first-party
 * provider. Undefined means no token is available, as when not logged in.
 */
export function getBridgeAccessToken(): string | undefined {
  const override = getBridgeTokenOverride()
  if (override !== undefined) return override
  if (!isFirstPartyProvider() || !isClaudeAISubscriber()) return undefined
  return getClaudeAIOAuthTokens()?.accessToken
}

/**
 * Base URL for bridge API calls: dev override first, then the production
 * OAuth config. Always returns a URL.
 */
export function getBridgeBaseUrl(): string {
  return getBridgeBaseUrlOverride() ?? getOauthConfig().BASE_API_URL
}

/**
 * Prefix for auto-generated Remote Control session names:
 * CLAUDE_REMOTE_CONTROL_SESSION_NAME_PREFIX, else the machine hostname.
 * Falls back to "remote-control" when sanitizing leaves nothing.
 */
export function getBridgeSessionNamePrefix(): string {
  const raw =
    process.env.CLAUDE_REMOTE_CONTROL_SESSION_NAME_PREFIX || hostname()
  return sanitizeSessionNamePrefix(raw) || 'remote-control'
}

/** Lowercase, collapse non-alphanumeric runs to '-', trim leading/trailing '-'. */
export function sanitizeSessionNamePrefix(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}
