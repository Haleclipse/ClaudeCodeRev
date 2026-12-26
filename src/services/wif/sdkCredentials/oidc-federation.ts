// Vendored from the Anthropic TypeScript SDK: exchanges an identity token for
// an access token.
import { nowAsSeconds, VERSION } from './runtime.js'
import {
  type AccessTokenProvider,
  FEDERATION_BETA_HEADER,
  GRANT_TYPE_JWT_BEARER,
  type IdentityTokenProvider,
  OAUTH_API_BETA_HEADER,
  parseTokenResponse,
  redactSensitive,
  requireSecureTokenEndpoint,
  TOKEN_ENDPOINT,
  WorkloadIdentityError,
} from './types.js'

export function oidcFederationProvider(options: {
  identityTokenProvider: IdentityTokenProvider
  federationRuleId: string
  organizationId: string
  serviceAccountId?: string
  baseURL: string
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  userAgent?: string
}): AccessTokenProvider {
  return async () => {
    requireSecureTokenEndpoint(options.baseURL)
    const identityToken = await options.identityTokenProvider()
    if (identityToken.length > 16384) {
      throw new WorkloadIdentityError(
        `Identity token is ${Math.ceil(identityToken.length / 1024)} KiB, exceeds the 16 KiB assertion limit`,
      )
    }
    const body: Record<string, string> = {
      grant_type: GRANT_TYPE_JWT_BEARER,
      assertion: identityToken,
      federation_rule_id: options.federationRuleId,
      organization_id: options.organizationId,
    }
    if (options.serviceAccountId) {
      body.service_account_id = options.serviceAccountId
    }
    const url = `${options.baseURL}${TOKEN_ENDPOINT}`
    let response: Response
    try {
      response = await options.fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'anthropic-beta': `${OAUTH_API_BETA_HEADER},${FEDERATION_BETA_HEADER}`,
          'User-Agent':
            options.userAgent ||
            `anthropic-sdk-typescript/${VERSION} oidcFederationProvider`,
        },
        body: JSON.stringify(body),
      })
    } catch (error) {
      throw new WorkloadIdentityError(
        `Failed to reach token endpoint ${url}: ${error}`,
      )
    }
    const requestId = response.headers.get('Request-Id')
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const redacted = redactSensitive(text)
      throw new WorkloadIdentityError(
        `Token exchange failed with status ${response.status}${requestId ? ` (request-id ${requestId})` : ''}: ${redacted}`,
        response.status,
        redacted,
        requestId,
      )
    }
    const data = await parseTokenResponse(response, requestId)
    const expiresIn = Number(data.expires_in)
    if (!Number.isFinite(expiresIn)) {
      throw new WorkloadIdentityError(
        `Token endpoint response missing required fields: ${JSON.stringify(redactSensitive(data))}`,
        response.status,
        redactSensitive(data),
        requestId,
      )
    }
    return { token: data.access_token, expiresAt: nowAsSeconds() + expiresIn }
  }
}
