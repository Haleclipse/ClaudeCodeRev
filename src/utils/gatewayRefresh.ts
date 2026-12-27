/**
 * Refresh of the Cloud gateway JWT with the identity provider's refresh token.
 */

import type { AxiosError } from 'axios'
import { z } from 'zod'
import {
  type GatewayAuth,
  getGatewayAuth,
  getGatewayRefreshInFlight,
  setGatewayAuth,
  setGatewayRefreshInFlight,
} from '../bootstrap/state.js'
import { externalHttp } from '../services/http/externalHttp.js'
import { logForDebugging } from './debug.js'
import { errorMessage } from './errors.js'
import { lazySchema } from './lazySchema.js'
import { getSecureStorage } from './secureStorage/index.js'

// A JWT is refreshed once it is this close to expiry
const REFRESH_MARGIN_MS = 5 * 60 * 1000

const refreshResponseSchema = lazySchema(() =>
  z.object({
    access_token: z.string(),
    expires_in: z.number(),
    refresh_token: z.string().optional(),
  }),
)

/**
 * Refreshes the gateway JWT when it is about to expire and there is a refresh
 * token. Callers share the refresh that is in flight.
 */
export function refreshGatewayAuthIfNeeded(): Promise<void> {
  const auth = getGatewayAuth()
  if (
    !auth?.idpRefreshToken ||
    auth.expiresAt - Date.now() >= REFRESH_MARGIN_MS
  ) {
    return Promise.resolve()
  }
  const inFlight = getGatewayRefreshInFlight()
  if (inFlight) return inFlight
  const refresh = refreshGatewayAuth(auth, auth.idpRefreshToken).finally(() =>
    setGatewayRefreshInFlight(null),
  )
  setGatewayRefreshInFlight(refresh)
  return refresh
}

// Failures are logged, not thrown
async function refreshGatewayAuth(
  auth: GatewayAuth,
  refreshToken: string,
): Promise<void> {
  try {
    const { data } = await externalHttp.post(
      `${auth.url}/oauth/token`,
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }).toString(),
      {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 10000,
      },
    )
    const parsed = refreshResponseSchema().safeParse(data)
    if (!parsed.success) {
      logForDebugging(
        '[gateway-refresh] malformed response; will retry later',
      )
      return
    }
    if (getGatewayAuth() !== auth) {
      logForDebugging(
        '[gateway-refresh] auth changed mid-refresh; discarding',
      )
      return
    }
    await persistRefreshOutcome(auth, refreshToken, () => ({
      url: auth.url,
      jwt: parsed.data.access_token,
      expiresAt: Date.now() + parsed.data.expires_in * 1000,
      idpRefreshToken: parsed.data.refresh_token ?? auth.idpRefreshToken,
    }))
    logForDebugging('[gateway-refresh] refreshed gateway JWT')
  } catch (error) {
    if (getOAuthErrorCode(error) === 'invalid_grant') {
      if (getGatewayAuth() !== auth) {
        logForDebugging(
          '[gateway-refresh] auth changed mid-refresh; discarding invalid_grant',
        )
        return
      }
      logForDebugging(
        '[gateway-refresh] IdP rejected refresh token; clearing it',
        { level: 'warn' },
      )
      try {
        await persistRefreshOutcome(auth, refreshToken, stored => ({
          ...stored,
          idpRefreshToken: undefined,
        }))
      } catch (writeError) {
        logForDebugging(
          `[gateway-refresh] secureStorage write failed: ${errorMessage(writeError)}`,
          { level: 'warn' },
        )
      }
    } else {
      logForDebugging(
        `[gateway-refresh] transient failure: ${errorMessage(error)}`,
      )
    }
  }
}

/**
 * Writes `apply(stored credential)` to secure storage and makes it the current
 * one. A stored refresh token that differs from the one just used was rotated
 * elsewhere: the stored credential is taken and nothing is written. Nothing is
 * applied if the current credential changed meanwhile.
 */
async function persistRefreshOutcome(
  auth: GatewayAuth,
  refreshToken: string,
  apply: (stored: GatewayAuth) => GatewayAuth,
): Promise<void> {
  let next = apply(auth)
  try {
    await getSecureStorage().mutate(data => {
      const stored = data?.enterpriseGateway as GatewayAuth | undefined
      if (stored && stored.idpRefreshToken !== refreshToken) {
        next = stored
        return data
      }
      next = apply(stored ?? auth)
      return { ...data, enterpriseGateway: next }
    })
  } catch (error) {
    logForDebugging(
      `[gateway-refresh] secureStorage write failed; applying refreshed credential in-memory only: ${errorMessage(error)}`,
      { level: 'warn' },
    )
  }
  if (getGatewayAuth() !== auth) {
    logForDebugging(
      '[gateway-refresh] auth changed during persist; discarding outcome',
    )
    return
  }
  setGatewayAuth(next)
}

/** The `error` code of an axios error's response body. */
function getOAuthErrorCode(error: unknown): string | undefined {
  if (
    !error ||
    typeof error !== 'object' ||
    !('isAxiosError' in error) ||
    !error.isAxiosError
  ) {
    return
  }
  const data = (error as AxiosError).response?.data
  if (typeof data === 'object' && data !== null && 'error' in data) {
    const code = data.error
    return typeof code === 'string' ? code : undefined
  }
  return
}
