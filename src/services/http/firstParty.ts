/**
 * Requests to Anthropic-operated APIs. Nothing is sent in
 * essential-traffic-only mode or with a provider other than the first-party
 * API; the result then says why.
 */

import axios, { type AxiosResponse, type ResponseType } from 'axios'
import { getOauthConfig } from '../../constants/oauth.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getClaudeAIOAuthTokens,
} from '../../utils/auth.js'
import { logForDebugging } from '../../utils/debug.js'
import { getAuthHeaders, getAuthHeadersAsync } from '../../utils/http.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { getSessionIngressAuthToken } from '../../utils/sessionIngressAuth.js'
import { getOAuthHeaders, prepareApiRequest } from '../../utils/teleport/api.js'
import { getClaudeCodeUserAgent } from '../../utils/userAgent.js'

type FirstPartyHost = 'api' | 'claude-ai' | 'mcp-proxy'

export type FirstPartyRequestOptions = {
  /**
   * Credential to send. By default the getAuthHeaders() result, which must
   * carry no error. 'async' resolves it with getAuthHeadersAsync();
   * 'optional' sends the request even when there is none; 'none' sends no
   * credential; 'teleport-org' refreshes the OAuth token if needed, sends it
   * with the organization headers and fills in ':orgUUID' in the path;
   * 'session-jwt' sends the session ingress token.
   */
  auth?: 'async' | 'optional' | 'none' | 'teleport-org' | 'session-jwt'
  /**
   * Try an OAuth token refresh before the default getAuthHeaders()
   * credential; a failed refresh is only logged
   */
  refreshOAuth?: boolean
  /** 'api' by default */
  host?: FirstPartyHost
  bypassEssentialTrafficOnly?: boolean
  headers?: Record<string, string>
  /** 15 seconds by default */
  timeout?: number
  signal?: AbortSignal
  responseType?: ResponseType
  validateStatus?: (status: number) => boolean
}

// strictNullChecks is off and `ok` does not narrow, so each member lists the
// other's fields
export type FirstPartyResult<T> =
  | {
      ok: true
      data: T
      status: number
      response: AxiosResponse<T>
      reason?: undefined
      detail?: undefined
    }
  | {
      ok: false
      reason: 'essential-traffic-only' | 'data-residency' | 'no-auth'
      // Why no credential was found, with 'no-auth'
      detail?: string
      data?: undefined
      status?: undefined
      response?: undefined
    }

function getFirstPartyBaseUrl(host: FirstPartyHost): string {
  const oauthConfig = getOauthConfig()
  switch (host) {
    case 'api':
      return oauthConfig.BASE_API_URL
    case 'claude-ai':
      return oauthConfig.CLAUDE_AI_ORIGIN
    case 'mcp-proxy':
      return oauthConfig.MCP_PROXY_URL
  }
}

async function firstPartyRequest<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  data: unknown,
  options: FirstPartyRequestOptions = {},
): Promise<FirstPartyResult<T>> {
  if (!options.bypassEssentialTrafficOnly && isEssentialTrafficOnly()) {
    return { ok: false, reason: 'essential-traffic-only' }
  }
  if (getAPIProvider() !== 'firstParty') {
    return { ok: false, reason: 'data-residency' }
  }

  let authHeaders: Record<string, string> = {}
  let path = url
  if (options.auth === 'teleport-org') {
    await checkAndRefreshOAuthTokenIfNeeded()
    if (!getClaudeAIOAuthTokens()?.accessToken) {
      return { ok: false, reason: 'no-auth', detail: 'No OAuth token in keychain' }
    }
    const { accessToken, orgUUID } = await prepareApiRequest()
    authHeaders = {
      ...getOAuthHeaders(accessToken),
      'x-organization-uuid': orgUUID,
    }
    path = url.replace(':orgUUID', orgUUID)
  } else if (options.auth === 'session-jwt') {
    const token = getSessionIngressAuthToken()
    if (!token) {
      return { ok: false, reason: 'no-auth', detail: 'No session access token' }
    }
    authHeaders = { Authorization: `Bearer ${token}` }
  } else if (options.auth !== 'none') {
    if (options.refreshOAuth) {
      try {
        await checkAndRefreshOAuthTokenIfNeeded()
      } catch (error) {
        logForDebugging(
          `firstPartyApi: refreshOAuth failed (${error instanceof Error ? error.message : error}); proceeding with cached token`,
        )
      }
    }
    const auth =
      options.auth === 'async'
        ? await getAuthHeadersAsync()
        : getAuthHeaders()
    if (auth.error && options.auth !== 'optional') {
      return { ok: false, reason: 'no-auth', detail: auth.error }
    }
    authHeaders = auth.headers
  }

  const response = await axios.request<T>({
    method,
    baseURL: getFirstPartyBaseUrl(options.host ?? 'api'),
    url: path,
    data,
    timeout: options.timeout ?? 15000,
    signal: options.signal,
    responseType: options.responseType,
    validateStatus: options.validateStatus,
    headers: {
      'User-Agent': getClaudeCodeUserAgent(),
      ...authHeaders,
      ...options.headers,
    },
  })
  return {
    ok: true,
    data: response.data,
    status: response.status,
    response,
  }
}

export const firstPartyApi = {
  get<T = unknown>(url: string, options?: FirstPartyRequestOptions) {
    return firstPartyRequest<T>('GET', url, undefined, options)
  },
  post<T = unknown>(
    url: string,
    data?: unknown,
    options?: FirstPartyRequestOptions,
  ) {
    return firstPartyRequest<T>('POST', url, data, options)
  },
  put<T = unknown>(
    url: string,
    data?: unknown,
    options?: FirstPartyRequestOptions,
  ) {
    return firstPartyRequest<T>('PUT', url, data, options)
  },
  patch<T = unknown>(
    url: string,
    data?: unknown,
    options?: FirstPartyRequestOptions,
  ) {
    return firstPartyRequest<T>('PATCH', url, data, options)
  },
  delete<T = unknown>(url: string, options?: FirstPartyRequestOptions) {
    return firstPartyRequest<T>('DELETE', url, undefined, options)
  },
}
