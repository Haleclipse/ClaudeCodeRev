// Vendored from the Anthropic TypeScript SDK: shared constants, types and
// helpers of the credential chain.
import { AnthropicError } from '@anthropic-ai/sdk'

export type AccessToken = {
  token: string
  expiresAt: number | null
}

export type AccessTokenProvider = (options?: {
  forceRefresh?: boolean
}) => Promise<AccessToken>

export type IdentityTokenProvider = () => string | Promise<string>

export type AuthenticationConfig = {
  type: string
  credentials_path?: string
  client_id?: string
  federation_rule_id?: string
  service_account_id?: string
  identity_token?: { source: string; path?: string }
  scope?: string
}

export type CredentialsConfig = {
  organization_id?: string
  workspace_id?: string
  base_url?: string
  authentication: AuthenticationConfig
}

export type CredentialsFile = {
  version?: string
  type?: string
  access_token?: string
  expires_at?: number | null
  refresh_token?: string
}

export type CredentialResolverOptions = {
  baseURL: string
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  userAgent?: string
  onSafetyWarning?: (message: string) => void
  onCacheWriteError?: (error: unknown) => void
}

export type CredentialResult = {
  provider: AccessTokenProvider
  extraHeaders: Record<string, string>
  baseURL: string | undefined
}

export type TokenResponse = {
  access_token: string
  token_type?: string
  expires_in?: number | string
  refresh_token?: string
}

export function requireSecureTokenEndpoint(baseURL: string | undefined): void {
  if (!baseURL) return
  let url: URL
  try {
    url = new URL(baseURL)
  } catch (error) {
    throw new WorkloadIdentityError(
      `Invalid token endpoint base URL "${baseURL}": ${error}`,
    )
  }
  if (url.protocol === 'https:') return
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    url.protocol === 'http:' &&
    (host === 'localhost' || host === '127.0.0.1' || host === '::1')
  ) {
    return
  }
  throw new WorkloadIdentityError(
    `Refusing to send credential over non-https token endpoint "${baseURL}"`,
  )
}

export async function parseTokenResponse(
  response: Response,
  requestId: string | null,
): Promise<TokenResponse> {
  const text = await readLimitedText(response)
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new WorkloadIdentityError(
      `Token endpoint returned non-JSON response (status ${response.status})`,
      response.status,
      redactSensitive(text),
      requestId,
    )
  }
  if (!data.access_token) {
    throw new WorkloadIdentityError(
      `Token endpoint response missing access_token: ${JSON.stringify(redactSensitive(data))}`,
      response.status,
      redactSensitive(data),
      requestId,
    )
  }
  if (data.token_type && data.token_type.toLowerCase() !== 'bearer') {
    throw new WorkloadIdentityError(
      `Token endpoint response: unsupported token_type "${data.token_type}" (want Bearer)`,
      response.status,
      redactSensitive(data),
      requestId,
    )
  }
  return data
}

export function redactSensitive(body: unknown): unknown {
  if (body == null) return body
  if (typeof body === 'string') {
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      if (body.length <= MAX_ERROR_BODY_LENGTH) return body
      return (
        body.slice(0, MAX_ERROR_BODY_LENGTH) +
        `... <${body.length - MAX_ERROR_BODY_LENGTH} more chars>`
      )
    }
    return JSON.stringify(redactSensitive(parsed))
  }
  if (typeof body === 'object' && !Array.isArray(body)) {
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(body)) {
      if (ERROR_FIELDS.has(key)) result[key] = value
    }
    return result
  }
  return null
}

export async function checkCredentialsFileSafety(
  filePath: string,
  onWarning: (message: string) => void = () => {},
): Promise<void> {
  if (typeof process === 'undefined') return
  const fs = await import('fs')
  let realPath = filePath
  let stats
  try {
    realPath = await fs.promises.realpath(filePath)
    stats = await fs.promises.stat(realPath)
  } catch {
    return
  }
  const mode = stats.mode & 0o777
  if (mode & 0o022) {
    throw new WorkloadIdentityError(
      `Credentials file at ${realPath} is group/world-writable (mode 0o${mode.toString(8)}); this allows other local users to plant tokens. Run \`chmod 600 ${realPath}\`.`,
    )
  }
  if (mode & 0o044) {
    throw new WorkloadIdentityError(
      `Credentials file at ${realPath} is group/world-readable (mode 0o${mode.toString(8)}); run \`chmod 600 ${realPath}\` before retrying.`,
    )
  }
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    onWarning(
      `credentials file at ${realPath} is owned by uid ${stats.uid} (current process uid ${process.getuid()}); verify this is intentional.`,
    )
  }
}

export async function writeCredentialsFileAtomic(
  filePath: string,
  data: unknown,
): Promise<void> {
  const fs = await import('fs')
  const path = await import('path')
  const dir = path.dirname(filePath)
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    const handle = await fs.promises.open(tmpPath, 'w', 0o600)
    try {
      await handle.writeFile(JSON.stringify(data, null, 2))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.promises.rename(tmpPath, filePath)
  } catch (error) {
    await fs.promises.unlink(tmpPath).catch(() => {})
    throw error
  }
  try {
    const dirHandle = await fs.promises.open(dir, 'r')
    try {
      await dirHandle.sync()
    } finally {
      await dirHandle.close()
    }
  } catch {}
}

async function readLimitedText(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (length + value.length > MAX_RESPONSE_BYTES) {
      const remaining = MAX_RESPONSE_BYTES - length
      if (remaining > 0) chunks.push(value.subarray(0, remaining))
      await reader.cancel()
      break
    }
    chunks.push(value)
    length += value.length
  }
  let bytes: Uint8Array
  if (chunks.length === 1) {
    bytes = chunks[0]!
  } else {
    bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
  }
  return new TextDecoder('utf-8').decode(bytes)
}

export const GRANT_TYPE_JWT_BEARER =
  'urn:ietf:params:oauth:grant-type:jwt-bearer'
export const GRANT_TYPE_REFRESH_TOKEN = 'refresh_token'
export const TOKEN_ENDPOINT = '/v1/oauth/token'
export const OAUTH_API_BETA_HEADER = 'oauth-2025-04-20'
export const FEDERATION_BETA_HEADER = 'oidc-federation-2026-04-01'
export const ADVISORY_REFRESH_THRESHOLD_IN_SECONDS = 120
export const MANDATORY_REFRESH_THRESHOLD_IN_SECONDS = 30
export const ADVISORY_REFRESH_BACKOFF_IN_SECONDS = 5
const MAX_RESPONSE_BYTES = 1024 * 1024
const MAX_ERROR_BODY_LENGTH = 2000
const ERROR_FIELDS = new Set(['error', 'error_description', 'error_uri'])

export class WorkloadIdentityError extends AnthropicError {
  statusCode: number | null
  body: unknown
  requestId: string | null
  constructor(
    message: string,
    statusCode: number | null = null,
    body: unknown = null,
    requestId: string | null = null,
  ) {
    super(message)
    this.statusCode = statusCode
    this.body = body
    this.requestId = requestId
  }
}
