/**
 * Telemetry identity attributes taken from the Cloud gateway JWT.
 */

import { z } from 'zod'
import { getGatewayAuth } from '../bootstrap/state.js'
import { lazySchema } from './lazySchema.js'
import { jsonParse } from './slowOperations.js'

const gatewayClaimsSchema = lazySchema(() =>
  z
    .object({
      sub: z.string().optional(),
      email: z.string().optional(),
      groups: z.array(z.string()).optional(),
    })
    .passthrough(),
)

const NO_ATTRIBUTES: Readonly<Record<string, string>> = Object.freeze({})

// Attributes of the JWT last seen
let cachedJwt: string | undefined
let cachedAttributes = NO_ATTRIBUTES

// Claims of the JWT payload; the signature is not verified
function decodeGatewayClaims(jwt: string) {
  const headerEnd = jwt.indexOf('.')
  const payloadEnd = jwt.indexOf('.', headerEnd + 1)
  if (headerEnd < 0 || payloadEnd < 0) return null
  try {
    const parsed = gatewayClaimsSchema().safeParse(
      jsonParse(
        Buffer.from(
          jwt.slice(headerEnd + 1, payloadEnd),
          'base64url',
        ).toString('utf8'),
      ),
    )
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/**
 * identity.source and user.* of the current gateway JWT; empty without one or
 * when it cannot be decoded.
 */
export function getGatewayIdentityAttributes(): Readonly<
  Record<string, string>
> {
  const jwt = getGatewayAuth()?.jwt
  if (jwt === cachedJwt) return cachedAttributes
  cachedJwt = jwt
  if (!jwt) return (cachedAttributes = NO_ATTRIBUTES)
  const claims = decodeGatewayClaims(jwt)
  if (!claims) return (cachedAttributes = NO_ATTRIBUTES)

  const attributes: Record<string, string> = {
    'identity.source': 'gateway-oidc',
  }
  if (claims.sub) attributes['user.id'] = claims.sub
  if (claims.email) attributes['user.email'] = claims.email
  if (claims.groups && claims.groups.length > 0) {
    attributes['user.groups'] = claims.groups.join(',')
  }
  return (cachedAttributes = Object.freeze(attributes))
}
