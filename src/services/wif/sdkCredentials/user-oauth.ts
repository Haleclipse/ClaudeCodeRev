// Vendored from the Anthropic TypeScript SDK: reads and refreshes the
// credentials file of a user_oauth profile.
import { CREDENTIALS_VERSION } from './credentials.js'
import { nowAsSeconds, VERSION } from './runtime.js'
import {
  type AccessTokenProvider,
  checkCredentialsFileSafety,
  GRANT_TYPE_REFRESH_TOKEN,
  MANDATORY_REFRESH_THRESHOLD_IN_SECONDS,
  OAUTH_API_BETA_HEADER,
  parseTokenResponse,
  redactSensitive,
  requireSecureTokenEndpoint,
  TOKEN_ENDPOINT,
  WorkloadIdentityError,
  writeCredentialsFileAtomic,
} from './types.js'

export function userOAuthProvider(config: {
  credentialsPath: string
  clientId?: string
  baseURL: string
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  userAgent?: string
  onSafetyWarning?: (message: string) => void
}): AccessTokenProvider {
  return async options => {
    const fs = await import('fs')
    await checkCredentialsFileSafety(
      config.credentialsPath,
      config.onSafetyWarning,
    )
    let content: string
    try {
      content = await fs.promises.readFile(config.credentialsPath, 'utf-8')
    } catch (error) {
      throw new WorkloadIdentityError(
        `Credentials file not found at ${config.credentialsPath}: ${error}`,
      )
    }
    let credentials
    try {
      credentials = JSON.parse(content)
    } catch (error) {
      throw new WorkloadIdentityError(
        `Credentials file at ${config.credentialsPath} is not valid JSON: ${error}`,
      )
    }
    const accessToken = credentials.access_token
    if (!accessToken) {
      throw new WorkloadIdentityError(
        `Credentials file at ${config.credentialsPath} must include 'access_token'`,
      )
    }
    const expiresAt = credentials.expires_at
    if (
      !options?.forceRefresh &&
      (expiresAt == null ||
        nowAsSeconds() < expiresAt - MANDATORY_REFRESH_THRESHOLD_IN_SECONDS)
    ) {
      return { token: accessToken, expiresAt: expiresAt ?? null }
    }
    const refreshToken = credentials.refresh_token
    if (!config.clientId || !refreshToken) {
      throw new WorkloadIdentityError(
        `Access token at ${config.credentialsPath} has expired and no refresh is available (client_id ${config.clientId ? 'set' : 'empty'}, refresh_token ${refreshToken ? 'set' : 'empty'})`,
      )
    }
    requireSecureTokenEndpoint(config.baseURL)
    const body = {
      grant_type: GRANT_TYPE_REFRESH_TOKEN,
      refresh_token: refreshToken,
      client_id: config.clientId,
    }
    const url = `${config.baseURL}${TOKEN_ENDPOINT}`
    let response: Response
    try {
      response = await config.fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'anthropic-beta': OAUTH_API_BETA_HEADER,
          'User-Agent':
            config.userAgent ||
            `anthropic-sdk-typescript/${VERSION} userOAuthProvider`,
        },
        body: JSON.stringify(body),
      })
    } catch (error) {
      throw new WorkloadIdentityError(
        `User OAuth refresh failed to reach token endpoint: ${error}`,
      )
    }
    const requestId = response.headers.get('Request-Id')
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new WorkloadIdentityError(
        `User OAuth refresh failed (HTTP ${response.status}): ${redactSensitive(text)}`,
        response.status,
        redactSensitive(text),
        requestId,
      )
    }
    const data = await parseTokenResponse(response, requestId)
    const expiresIn = Number(data.expires_in)
    if (!Number.isFinite(expiresIn)) {
      throw new WorkloadIdentityError(
        `User OAuth refresh response missing or invalid expires_in: ${JSON.stringify(redactSensitive(data))}`,
        response.status,
        redactSensitive(data),
        requestId,
      )
    }
    const newExpiresAt = nowAsSeconds() + expiresIn
    const newRefreshToken = data.refresh_token || refreshToken
    await writeCredentialsFileAtomic(config.credentialsPath, {
      ...credentials,
      version: CREDENTIALS_VERSION,
      type: 'oauth_token',
      access_token: data.access_token,
      expires_at: newExpiresAt,
      refresh_token: newRefreshToken,
    })
    return { token: data.access_token, expiresAt: newExpiresAt }
  }
}
