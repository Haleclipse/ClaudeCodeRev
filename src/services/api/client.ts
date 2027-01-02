import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk'
import { randomUUID } from 'crypto'
import memoize from 'lodash-es/memoize.js'
import { getAgentContext } from 'src/utils/agentContext.js'
import { encodeAgentIdForHeader } from 'src/utils/agentId.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getAnthropicApiKey,
  getApiKeyFromApiKeyHelper,
  getClaudeAIOAuthTokens,
  isAnthropicAuthEnabled,
  refreshAndGetAwsCredentials,
  refreshGcpCredentialsIfNeeded,
  shouldUseWIFAuth,
} from 'src/utils/auth.js'
import { isClaudeAISubscriberAuth } from 'src/utils/billingHeader.js'
import { isBgSession } from 'src/utils/concurrentSessions.js'
import { getUserAgent } from 'src/utils/http.js'
import {
  getCanonicalName,
  getMainLoopModel,
  getSmallFastModel,
} from 'src/utils/model/model.js'
import {
  type APIProvider,
  getAPIProvider,
  getAPIProviderForModel,
  isFirstPartyAnthropicBaseUrl,
} from 'src/utils/model/providers.js'
import {
  getProxyAuthFromHelper,
  getProxyFetchOptions,
} from 'src/utils/proxy.js'
import {
  getGatewayAuth,
  getIsNonInteractiveSession,
  getSessionId,
  isGatewayAuthExpired,
} from '../../bootstrap/state.js'
import { getOauthConfig } from '../../constants/oauth.js'
import {
  getMinDebugLogLevel,
  isDebugToStdErr,
  logForDebugging,
} from '../../utils/debug.js'
import { logForDiagnosticsNoPII } from '../../utils/diagLogs.js'
import {
  getAWSRegion,
  getDefaultVertexBaseUrl,
  getVertexRegionForModel,
  isEnvDefinedFalsy,
  isEnvTruthy,
  isRunningOnHomespace,
} from '../../utils/envUtils.js'
import { refreshGatewayAuthIfNeeded } from '../../utils/gatewayRefresh.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { textBefore } from '../../utils/stringUtils.js'
import { logFeatureOk } from '../analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { logEvent } from '../analytics/index.js'
import {
  getWIFCredentials,
  getWIFTokenCache,
} from '../wif/workloadIdentity.js'

/**
 * Environment variables for different client types:
 *
 * Direct API:
 * - ANTHROPIC_API_KEY: Required for direct API access
 *
 * AWS Bedrock:
 * - AWS credentials configured via aws-sdk defaults
 * - AWS_REGION or AWS_DEFAULT_REGION: Sets the AWS region for all models (default: us-east-1)
 * - ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: Optional. Override AWS region specifically for the small fast model (Haiku)
 *
 * Foundry (Azure):
 * - ANTHROPIC_FOUNDRY_RESOURCE: Your Azure resource name (e.g., 'my-resource')
 *   For the full endpoint: https://{resource}.services.ai.azure.com/anthropic/v1/messages
 * - ANTHROPIC_FOUNDRY_BASE_URL: Optional. Alternative to resource - provide full base URL directly
 *   (e.g., 'https://my-resource.services.ai.azure.com')
 *
 * Authentication (one of the following):
 * - ANTHROPIC_FOUNDRY_API_KEY: Your Microsoft Foundry API key (if using API key auth)
 * - Azure AD authentication: If no API key is provided, uses DefaultAzureCredential
 *   which supports multiple auth methods (environment variables, managed identity,
 *   Azure CLI, etc.). See: https://docs.microsoft.com/en-us/javascript/api/@azure/identity
 *
 * Vertex AI:
 * - Model-specific region variables (highest priority):
 *   - VERTEX_REGION_CLAUDE_3_5_HAIKU: Region for Claude 3.5 Haiku model
 *   - VERTEX_REGION_CLAUDE_HAIKU_4_5: Region for Claude Haiku 4.5 model
 *   - VERTEX_REGION_CLAUDE_3_5_SONNET: Region for Claude 3.5 Sonnet model
 *   - VERTEX_REGION_CLAUDE_3_7_SONNET: Region for Claude 3.7 Sonnet model
 * - CLOUD_ML_REGION: Optional. The default GCP region to use for all models
 *   If specific model region not specified above
 * - ANTHROPIC_VERTEX_PROJECT_ID: Required. Your GCP project ID
 * - Standard GCP credentials configured via google-auth-library
 *
 * Priority for determining region:
 * 1. Hardcoded model-specific environment variables
 * 2. Global CLOUD_ML_REGION variable
 * 3. Default region from config
 * 4. Fallback region (us-east5)
 */

function createStderrLogger(): ClientOptions['logger'] {
  return {
    error: (msg, ...args) =>
      // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
      console.error('[Anthropic SDK ERROR]', msg, ...args),
    // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
    warn: (msg, ...args) => console.error('[Anthropic SDK WARN]', msg, ...args),
    // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
    info: (msg, ...args) => console.error('[Anthropic SDK INFO]', msg, ...args),
    debug: (msg, ...args) =>
      // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
      console.error('[Anthropic SDK DEBUG]', msg, ...args),
  }
}

export async function getAnthropicClient({
  apiKey,
  maxRetries,
  model,
  fetchOverride,
  source,
}: {
  apiKey?: string
  maxRetries: number
  model?: string
  fetchOverride?: ClientOptions['fetch']
  source?: string
}): Promise<Anthropic> {
  const containerId = process.env.CLAUDE_CODE_CONTAINER_ID
  const remoteSessionId = process.env.CLAUDE_CODE_REMOTE_SESSION_ID
  const clientApp = process.env.CLAUDE_AGENT_SDK_CLIENT_APP
  const agentContext = getAgentContext()
  const customHeaders = getCustomHeaders()
  const isBg = isBgSession()
  const defaultHeaders: { [key: string]: string } = {
    'x-app': isBg ? 'cli-bg' : 'cli',
    'User-Agent': getUserAgent(),
    'X-Claude-Code-Session-Id': getSessionId(),
    ...customHeaders,
    ...(containerId && { 'x-claude-remote-container-id': containerId }),
    ...(remoteSessionId && { 'x-claude-remote-session-id': remoteSessionId }),
    // SDK consumers can identify their app/library for backend analytics
    ...(clientApp && { 'x-client-app': clientApp }),
    // Which subagent or teammate the request is for, and its parent
    ...(agentContext?.agentId && {
      'x-claude-code-agent-id': encodeAgentIdForHeader(agentContext.agentId),
    }),
    ...(agentContext?.parentAgentId && {
      'x-claude-code-parent-agent-id': encodeAgentIdForHeader(
        agentContext.parentAgentId,
      ),
    }),
  }

  // Log API client configuration for HFI debugging
  logForDebugging(
    `[API:request] Creating client, ANTHROPIC_CUSTOM_HEADERS present: ${!!process.env.ANTHROPIC_CUSTOM_HEADERS}, has Authorization header: ${!!customHeaders['Authorization']}`,
  )

  // Add additional protection header if enabled via env var
  const additionalProtectionEnabled = isEnvTruthy(
    process.env.CLAUDE_CODE_ADDITIONAL_PROTECTION,
  )
  if (additionalProtectionEnabled) {
    defaultHeaders['x-anthropic-additional-protection'] = 'true'
  }

  logForDebugging('[API:auth] OAuth token check starting')
  await checkAndRefreshOAuthTokenIfNeeded()
  logForDebugging('[API:auth] OAuth token check complete')

  const oauthTokens = getClaudeAIOAuthTokens()
  const isSubscriber = isClaudeAISubscriberAuth({
    anthropicAuthEnabled: isAnthropicAuthEnabled(),
    oauthScopes: oauthTokens?.scopes,
  })
  if (!isSubscriber && !getGatewayAuth()) {
    await configureApiKeyHeaders(defaultHeaders, getIsNonInteractiveSession())
  }

  await getProxyAuthFromHelper()

  const resolvedFetch = buildFetch(fetchOverride, source)

  const provider = getAPIProviderForModel(model)
  logProviderRouteOnce()
  const ARGS = {
    defaultHeaders,
    maxRetries,
    timeout: parseInt(process.env.API_TIMEOUT_MS || String(600 * 1000), 10),
    dangerouslyAllowBrowser: true,
    fetchOptions: getProxyFetchOptions({
      forAnthropicAPI: true,
      url: getProviderBaseUrl(provider, model),
    }) as ClientOptions['fetchOptions'],
    ...(resolvedFetch && {
      fetch: resolvedFetch,
    }),
    ...NO_DEFAULT_CREDENTIALS,
  }
  if (provider === 'gateway') {
    await refreshGatewayAuthIfNeeded()
    const auth = getGatewayAuth()
    if (!auth || isGatewayAuthExpired()) {
      throw new Error(
        'Cloud gateway session expired — run /login to reconnect.',
      )
    }
    const { rest } = splitAuthorizationHeader(ARGS.defaultHeaders)
    return new Anthropic({
      ...ARGS,
      defaultHeaders: { ...rest, Authorization: `Bearer ${auth.jwt}` },
      apiKey: null,
      baseURL: auth.url,
      authToken: auth.jwt,
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    })
  }
  if (provider === 'bedrock') {
    const { AnthropicBedrock } = await import('@anthropic-ai/bedrock-sdk')
    // Use region override for small fast model if specified
    const awsRegion = getAWSRegionForModel(model)
    const skipAuth = isEnvTruthy(process.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH)
    const defaultHeaderParts = splitAuthorizationHeader(ARGS.defaultHeaders)
    // ANTHROPIC_BEDROCK_SERVICE_TIER is sent as is, overriding the same header
    // from ANTHROPIC_CUSTOM_HEADERS
    const bedrockHeaders = {
      ...defaultHeaderParts.rest,
      Authorization: null,
      ...(process.env.ANTHROPIC_BEDROCK_SERVICE_TIER && {
        'X-Amzn-Bedrock-Service-Tier':
          process.env.ANTHROPIC_BEDROCK_SERVICE_TIER,
      }),
    }
    // Bearer (Bedrock API key) auth: AWS_BEARER_TOKEN_BEDROCK, or — when AWS
    // auth is skipped — the Authorization already in the default headers
    // (ANTHROPIC_CUSTOM_HEADERS, ANTHROPIC_AUTH_TOKEN or apiKeyHelper)
    const token = process.env.AWS_BEARER_TOKEN_BEDROCK?.trim()
    const bearer = token
      ? `Bearer ${token}`
      : skipAuth
        ? defaultHeaderParts.value
        : undefined
    // Refresh auth and get credentials with cache clearing
    const cachedCredentials =
      !bearer && !skipAuth ? await refreshAndGetAwsCredentials() : null

    const bedrockArgs: ConstructorParameters<typeof AnthropicBedrock>[0] = {
      ...ARGS,
      // SigV4 signing: an Authorization in the default headers (ANTHROPIC_AUTH_TOKEN,
      // apiKeyHelper, ANTHROPIC_CUSTOM_HEADERS) is not sent
      defaultHeaders: bedrockHeaders,
      awsRegion,
      apiKey: null,
      ...(skipAuth &&
        !bearer && {
          skipAuth: true,
        }),
      // Add the Bearer token for Bedrock API key authentication. It goes
      // through the SDK's apiKey (token without the "Bearer " prefix) and is
      // also sent as the Authorization header
      ...(bearer && {
        apiKey: bearer.match(/^Bearer (.+)$/i)?.[1] ?? bearer,
        defaultHeaders: {
          ...bedrockHeaders,
          Authorization: bearer,
        },
      }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    // we have always been lying about the return type - this doesn't support batching or models
    return (
      cachedCredentials
        ? new AnthropicBedrock({
            ...bedrockArgs,
            awsAccessKey: cachedCredentials.accessKeyId,
            awsSecretKey: cachedCredentials.secretAccessKey,
            awsSessionToken: cachedCredentials.sessionToken,
          })
        : new AnthropicBedrock(bedrockArgs)
    ) as unknown as Anthropic
  }
  if (provider === 'foundry') {
    const { AnthropicFoundry } = await import('@anthropic-ai/foundry-sdk')
    // Determine Azure AD token provider based on configuration
    // SDK reads ANTHROPIC_FOUNDRY_API_KEY by default
    let azureADTokenProvider: (() => Promise<string>) | undefined
    if (!process.env.ANTHROPIC_FOUNDRY_API_KEY) {
      if (isEnvTruthy(process.env.CLAUDE_CODE_SKIP_FOUNDRY_AUTH)) {
        // Mock token provider for testing/proxy scenarios (similar to Vertex mock GoogleAuth)
        azureADTokenProvider = () => Promise.resolve('')
      } else {
        // Use real Azure AD authentication with DefaultAzureCredential
        const {
          DefaultAzureCredential: AzureCredential,
          getBearerTokenProvider,
        } = await import('@azure/identity')
        azureADTokenProvider = getBearerTokenProvider(
          new AzureCredential(),
          'https://cognitiveservices.azure.com/.default',
        )
      }
    }

    const foundryArgs: ConstructorParameters<typeof AnthropicFoundry>[0] = {
      ...ARGS,
      ...(azureADTokenProvider && { azureADTokenProvider }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    // we have always been lying about the return type - this doesn't support batching or models
    return new AnthropicFoundry(foundryArgs) as unknown as Anthropic
  }
  if (provider === 'anthropicAws') {
    const { AnthropicAws } = await import('@anthropic-ai/aws-sdk')
    const skipAuth = isEnvTruthy(process.env.CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH)
    const defaultHeaderParts = splitAuthorizationHeader(ARGS.defaultHeaders)
    // When AWS auth is skipped, the Authorization already in the default
    // headers is used as a Bearer apiKey
    const bearer = skipAuth ? defaultHeaderParts.value : undefined
    const awsArgs: ConstructorParameters<typeof AnthropicAws>[0] = {
      ...ARGS,
      defaultHeaders: { ...defaultHeaderParts.rest, Authorization: null },
      ...(skipAuth &&
        !bearer && {
          skipAuth: true,
        }),
      ...(bearer && {
        apiKey: bearer.match(/^Bearer (.+)$/i)?.[1] ?? bearer,
        defaultHeaders: {
          ...defaultHeaderParts.rest,
          Authorization: bearer,
        },
      }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }

    // Without an API key, sign requests with AWS credentials (same refresh
    // path as Bedrock)
    if (!process.env.ANTHROPIC_AWS_API_KEY && !skipAuth) {
      const cachedCredentials = await refreshAndGetAwsCredentials()
      if (cachedCredentials) {
        awsArgs.awsAccessKey = cachedCredentials.accessKeyId
        awsArgs.awsSecretAccessKey = cachedCredentials.secretAccessKey
        awsArgs.awsSessionToken = cachedCredentials.sessionToken
      }
    }
    return new AnthropicAws(awsArgs) as unknown as Anthropic
  }
  if (provider === 'mantle') {
    const { AnthropicBedrockMantle } = await import('@anthropic-ai/bedrock-sdk')
    const skipAuth = isEnvTruthy(process.env.CLAUDE_CODE_SKIP_MANTLE_AUTH)
    const defaultHeaderParts = splitAuthorizationHeader(ARGS.defaultHeaders)
    // When AWS auth is skipped, the Authorization already in the default
    // headers is used as a Bearer apiKey
    const bearer = skipAuth ? defaultHeaderParts.value : undefined
    const token = process.env.AWS_BEARER_TOKEN_BEDROCK?.trim()
    // Without a bearer token, sign requests with AWS credentials (same
    // refresh path as Bedrock)
    const cachedCredentials =
      !token && !skipAuth ? await refreshAndGetAwsCredentials() : null
    return new AnthropicBedrockMantle({
      ...ARGS,
      // AWS_BEARER_TOKEN_BEDROCK also goes out as a Bearer Authorization header
      defaultHeaders: token
        ? {
            ...defaultHeaderParts.rest,
            Authorization: `Bearer ${token}`,
          }
        : { ...defaultHeaderParts.rest, Authorization: null },
      awsRegion: getAWSRegionForModel(model),
      ...(skipAuth && !bearer && { skipAuth: true }),
      ...(bearer && {
        apiKey: bearer.match(/^Bearer (.+)$/i)?.[1] ?? bearer,
        defaultHeaders: {
          ...defaultHeaderParts.rest,
          Authorization: bearer,
        },
      }),
      ...(cachedCredentials && {
        awsAccessKey: cachedCredentials.accessKeyId,
        awsSecretAccessKey: cachedCredentials.secretAccessKey,
        awsSessionToken: cachedCredentials.sessionToken,
      }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }) as unknown as Anthropic
  }
  if (provider === 'vertex') {
    // Refresh GCP credentials if gcpAuthRefresh is configured and credentials are expired
    // This is similar to how we handle AWS credential refresh for Bedrock
    if (!isEnvTruthy(process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH)) {
      await refreshGcpCredentialsIfNeeded()
    }

    const [{ AnthropicVertex }, { buildVertexGoogleAuth }] = await Promise.all([
      import('@anthropic-ai/vertex-sdk'),
      import('../../utils/model/vertexAuth.js'),
    ])
    // TODO: Cache either GoogleAuth instance or AuthClient to improve performance
    // Currently we create a new GoogleAuth instance for every getAnthropicClient() call
    // This could cause repeated authentication flows and metadata server checks
    // However, caching needs careful handling of:
    // - Credential refresh/expiration
    // - Environment variable changes (GOOGLE_APPLICATION_CREDENTIALS, project vars)
    // - Cross-request auth state management
    // See: https://github.com/googleapis/google-auth-library-nodejs/issues/390 for caching challenges

    // Prevent metadata server timeout by providing projectId as fallback
    // google-auth-library checks project ID in this order:
    // 1. Environment variables (GCLOUD_PROJECT, GOOGLE_CLOUD_PROJECT, etc.)
    // 2. Credential files (service account JSON, ADC file)
    // 3. gcloud config
    // 4. GCE metadata server (causes 12s timeout outside GCP)
    //
    // We only set projectId if user hasn't configured other discovery methods
    // to avoid interfering with their existing auth setup

    // Check project environment variables in same order as google-auth-library
    // See: https://github.com/googleapis/google-auth-library-nodejs/blob/main/src/auth/googleauth.ts
    const hasProjectEnvVar =
      process.env['GCLOUD_PROJECT'] ||
      process.env['GOOGLE_CLOUD_PROJECT'] ||
      process.env['gcloud_project'] ||
      process.env['google_cloud_project']

    // Check for credential file paths (service account or ADC)
    // Note: We're checking both standard and lowercase variants to be safe,
    // though we should verify what google-auth-library actually checks
    const hasKeyFile =
      process.env['GOOGLE_APPLICATION_CREDENTIALS'] ||
      process.env['google_application_credentials']

    const googleAuth = await buildVertexGoogleAuth(
      isEnvTruthy(process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH)
        ? { kind: 'skip' }
        : { kind: 'default' },
      // Only use ANTHROPIC_VERTEX_PROJECT_ID as last resort fallback
      // This prevents the 12-second metadata server timeout when:
      // - No project env vars are set AND
      // - No credential keyfile is specified AND
      // - ADC file exists but lacks project_id field
      //
      // Risk: If auth project != API target project, this could cause billing/audit issues
      // Mitigation: Users can set GOOGLE_CLOUD_PROJECT to override
      hasProjectEnvVar || hasKeyFile
        ? undefined
        : process.env.ANTHROPIC_VERTEX_PROJECT_ID,
    )

    const vertexArgs: ConstructorParameters<typeof AnthropicVertex>[0] = {
      ...ARGS,
      region: getVertexRegionForModel(model),
      googleAuth,
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    // we have always been lying about the return type - this doesn't support batching or models
    return new AnthropicVertex(vertexArgs) as unknown as Anthropic
  }

  // Determine authentication method based on available tokens
  const resolvedApiKey = apiKey || getAnthropicApiKey()

  // Workload Identity Federation: used when there is no API key and
  // shouldUseWIFAuth(). The WIF token replaces any Authorization header.
  if (!resolvedApiKey && shouldUseWIFAuth()) {
    const tokenCache = await getWIFTokenCache()
    if (tokenCache !== null) {
      const credentials = await getWIFCredentials()
      const { rest } = splitAuthorizationHeader(defaultHeaders)
      const token = await tokenCache.getToken()
      return new Anthropic({
        apiKey: null,
        authToken: token,
        baseURL: process.env.ANTHROPIC_BASE_URL || credentials?.baseURL,
        ...ARGS,
        defaultHeaders: {
          ...rest,
          Authorization: `Bearer ${token}`,
          ...credentials?.extraHeaders,
        },
        ...(isDebugToStdErr() && { logger: createStderrLogger() }),
      })
    }
  }

  const clientConfig: ConstructorParameters<typeof Anthropic>[0] = {
    apiKey: isSubscriber ? null : resolvedApiKey,
    authToken: isSubscriber ? oauthTokens?.accessToken : undefined,
    // Set baseURL from OAuth config when using staging OAuth
    ...(process.env.USER_TYPE === 'ant' &&
      isEnvTruthy(process.env.USE_STAGING_OAUTH) && {
        baseURL: getOauthConfig().BASE_API_URL,
      }),
    ...ARGS,
    ...(isDebugToStdErr() && { logger: createStderrLogger() }),
  }

  return new Anthropic(clientConfig)
}

async function configureApiKeyHeaders(
  headers: Record<string, string>,
  isNonInteractiveSession: boolean,
): Promise<void> {
  const envAuthToken = isRunningOnHomespace()
    ? undefined
    : process.env.ANTHROPIC_AUTH_TOKEN
  const token =
    envAuthToken || (await getApiKeyFromApiKeyHelper(isNonInteractiveSession))
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
}

// Base URL the provider's client sends requests to; NO_PROXY is matched
// against it
function getProviderBaseUrl(
  provider: APIProvider,
  model: string | undefined,
): string | undefined {
  switch (provider) {
    case 'bedrock':
      return (
        process.env.ANTHROPIC_BEDROCK_BASE_URL ||
        `https://bedrock-runtime.${getAWSRegionForModel(model)}.amazonaws.com`
      )
    case 'mantle':
      return (
        process.env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL ||
        `https://bedrock-mantle.${getAWSRegionForModel(model)}.api.aws`
      )
    case 'anthropicAws':
      return (
        process.env.ANTHROPIC_AWS_BASE_URL ||
        `https://aws-external-anthropic.${getAWSRegion()}.api.aws`
      )
    case 'vertex':
      return (
        process.env.ANTHROPIC_VERTEX_BASE_URL ||
        getDefaultVertexBaseUrl(getVertexRegionForModel(model))
      )
    case 'foundry': {
      const resource = process.env.ANTHROPIC_FOUNDRY_RESOURCE
      return (
        process.env.ANTHROPIC_FOUNDRY_BASE_URL ||
        (resource ? `https://${resource}.services.ai.azure.com` : undefined)
      )
    }
    case 'firstParty':
      return process.env.ANTHROPIC_BASE_URL || getOauthConfig().BASE_API_URL
  }
}

// AWS region for a request: ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION when the
// model is the small fast model (compared by canonical name) and that model is
// not the main loop model, else the default AWS region.
function getAWSRegionForModel(model: string | undefined): string {
  const smallFastModelRegion = process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION
  if (model && smallFastModelRegion) {
    const smallFastModel = getSmallFastModel()
    if (
      smallFastModel !== getMainLoopModel() &&
      getCanonicalName(model) === getCanonicalName(smallFastModel)
    ) {
      return smallFastModelRegion
    }
  }
  return getAWSRegion()
}

// Split headers into the Authorization value (case-insensitive) and the rest.
function splitAuthorizationHeader(headers: Record<string, string>): {
  value: string | undefined
  rest: Record<string, string>
} {
  const rest: Record<string, string> = {}
  let value: string | undefined
  for (const [key, headerValue] of Object.entries(headers)) {
    if (key.toLowerCase() === 'authorization') value = headerValue
    else rest[key] = headerValue
  }
  return { value, rest }
}

function getCustomHeaders(): Record<string, string> {
  const customHeaders: Record<string, string> = {}
  const customHeadersEnv = process.env.ANTHROPIC_CUSTOM_HEADERS

  if (!customHeadersEnv) return customHeaders

  // Split by newlines to support multiple headers
  const headerStrings = customHeadersEnv.split(/\n|\r\n/)

  for (const headerString of headerStrings) {
    if (!headerString.trim()) continue

    // Parse header in format "Name: Value" (curl style). Split on first `:`
    // then trim — avoids regex backtracking on malformed long header lines.
    const colonIdx = headerString.indexOf(':')
    if (colonIdx === -1) continue
    const name = headerString.slice(0, colonIdx).trim()
    const value = headerString.slice(colonIdx + 1).trim()
    if (name) {
      customHeaders[name] = value
    }
  }

  return customHeaders
}

// Reports the provider route once per process
const logProviderRouteOnce = memoize(() => logFeatureOk('provider_route'))

// A preset, empty auth state for the SDK client: with it, empty apiKey and
// authToken do not start the SDK's default credential resolution (config
// directory profile, federation environment variables). `__auth` is not part
// of ClientOptions.
const NO_DEFAULT_CREDENTIALS = {
  __auth: {
    provider: null,
    tokenCache: null,
    resolution: null,
    error: null,
    extraHeaders: {},
  },
} as object

export const CLIENT_REQUEST_ID_HEADER = 'x-client-request-id'

export class StreamIdleTimeoutError extends Error {
  idleMs: number
  bytesReceived: number
  ttfbMs: number | undefined
  /** Whether a read of the response body was outstanding */
  bodyReadPending: boolean
  /** The cf-ray header of the response */
  cfRay: string | undefined
  constructor(
    idleMs: number,
    bytesReceived = 0,
    ttfbMs?: number,
    bodyReadPending = true,
    cfRay?: string,
  ) {
    super(`stream idle: no bytes for ${idleMs}ms`)
    this.name = 'StreamIdleTimeoutError'
    this.idleMs = idleMs
    this.bytesReceived = bytesReceived
    this.ttfbMs = ttfbMs
    this.bodyReadPending = bodyReadPending
    this.cfRay = cfRay
  }
}

/**
 * Idle timeout for streamed responses, from CLAUDE_STREAM_IDLE_TIMEOUT_MS
 * (parsed as a whole string by Number); never below 300000 ms.
 */
export function getStreamIdleTimeoutMs(): number {
  return Math.max(
    Number(process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS) || 0,
    300_000,
  )
}

/**
 * Errors the stream with StreamIdleTimeoutError when no bytes arrive for
 * idleMs (the timer re-arms on every chunk) and cancels the source with the
 * same error. While bytes are missing it logs a [Stall] line at each
 * threshold. The timers are cleared when the source ends or fails and when the
 * stream is cancelled. Each chunk also records its arrival time in
 * `chunkTimes`.
 */
function withStreamIdleTimeout(
  body: ReadableStream<Uint8Array>,
  idleMs: number,
  cfRay: string | undefined,
  chunkTimes?: { lastAt: number },
): ReadableStream<Uint8Array> {
  let timer: ReturnType<typeof setTimeout> | null = null
  let stallTimer: ReturnType<typeof setTimeout> | null = null
  let stallStage = 0
  let bytesTotal = 0
  const streamStartedAt = performance.now()
  // When the first chunk that carries bytes arrived
  let firstByteAt: number | null = null
  let bodyReadPending = false
  const stallThresholdsMs = [15000, 30000, 60000, 120000]
  const clearStallTimer = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer)
      stallTimer = null
    }
  }
  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }
  const clearAll = () => {
    clear()
    clearStallTimer()
  }
  let armedAt = 0
  const armStallTimer = (
    controller: ReadableStreamDefaultController<Uint8Array>,
  ) => {
    clearStallTimer()
    if (stallStage >= stallThresholdsMs.length) return
    const thresholdMs = stallThresholdsMs[stallStage]!
    const elapsedMs = performance.now() - armedAt
    stallTimer = setTimeout(
      () => {
        stallTimer = null
        if (controller.desiredSize === null) return
        // Fired well short of its threshold since the last chunk: re-arm only
        if (performance.now() - armedAt < thresholdMs / 2) {
          armStallTimer(controller)
          return
        }
        try {
          logForDebugging(
            `[Stall] stream_idle_partial lastChunkAgeMs=${Math.round(performance.now() - armedAt)} bytesTotal=${bytesTotal} idleDeadlineMs=${idleMs}`,
            { level: 'warn' },
          )
        } catch {}
        stallStage++
        armStallTimer(controller)
      },
      Math.max(0, thresholdMs - elapsedMs),
    )
    stallTimer.unref?.()
  }
  const arm = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    clearAll()
    armedAt = performance.now()
    stallStage = 0
    armStallTimer(controller)
    timer = setTimeout(() => {
      timer = null
      // How much later than the idle window the timer actually fired
      const lateMs = Math.round(performance.now() - armedAt - idleMs)
      // desiredSize is null once the stream has errored or been cancelled
      const readableErrored = controller.desiredSize === null
      // The monotonic clock saw less than half the idle window: the machine
      // was asleep or suspended, so start a fresh window instead of erroring
      if (lateMs < -idleMs / 2) {
        logForDebugging(
          `[byte-watchdog] suppressed: late=${lateMs}ms (sleep/suspend), re-arming`,
        )
        arm(controller)
        return
      }
      try {
        logForDebugging(
          `[byte-watchdog] firing: idle=${idleMs}ms late=${lateMs}ms errored=${readableErrored} bodyReadPending=${bodyReadPending}`,
          { level: 'warn' },
        )
        logForDiagnosticsNoPII('warn', 'cli_byte_watchdog_fired', {
          idle_ms: idleMs,
          late_ms: lateMs,
          readable_errored: readableErrored,
          body_read_pending: bodyReadPending,
        })
        if (lateMs >= 1000) {
          logEvent('tengu_byte_watchdog_fired_late', {
            idle_ms: idleMs,
            late_ms: lateMs,
            readable_errored: readableErrored,
          })
        }
      } catch {}
      const error = new StreamIdleTimeoutError(
        idleMs,
        bytesTotal,
        firstByteAt !== null
          ? Math.round(firstByteAt - streamStartedAt)
          : undefined,
        bodyReadPending,
        cfRay,
      )
      try {
        controller.error(error)
      } catch {}
      reader.cancel(error).catch(() => {})
    }, idleMs)
    timer.unref?.()
  }
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      arm(controller)
    },
    async pull(controller) {
      bodyReadPending = true
      let result: Awaited<ReturnType<typeof reader.read>>
      try {
        result = await reader.read()
      } catch (error) {
        bodyReadPending = false
        clearAll()
        try {
          controller.error(error)
        } catch {}
        return
      }
      bodyReadPending = false
      if (result.done) {
        clearAll()
        try {
          controller.close()
        } catch {}
        return
      }
      const chunk = result.value
      if (firstByteAt === null && chunk.byteLength > 0) {
        firstByteAt = performance.now()
      }
      bytesTotal += chunk.byteLength
      if (chunkTimes) chunkTimes.lastAt = performance.now()
      arm(controller)
      controller.enqueue(chunk)
    },
    cancel(reason) {
      clearAll()
      return reader.cancel(reason)
    },
  })
}

function isByteWatchdogEnabled(): boolean {
  if (isEnvDefinedFalsy(process.env.CLAUDE_ENABLE_BYTE_WATCHDOG)) return false
  if (isEnvTruthy(process.env.CLAUDE_ENABLE_BYTE_WATCHDOG)) return true
  return getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_stream_watchdog_default_on',
    true,
  )
}

function buildFetch(
  fetchOverride: ClientOptions['fetch'],
  source: string | undefined,
): ClientOptions['fetch'] {
  // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
  const inner = fetchOverride ?? globalThis.fetch
  // Only send to the first-party API (and Claude Platform on AWS at its default
  // endpoint) — Bedrock/Vertex/Foundry don't log it and unknown headers risk
  // rejection by strict proxies (inc-4029 class).
  const provider = getAPIProvider()
  const injectClientRequestId =
    (provider === 'firstParty' && isFirstPartyAnthropicBaseUrl()) ||
    (provider === 'anthropicAws' && !process.env.ANTHROPIC_AWS_BASE_URL)
  return async (input, init) => {
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    const headers = new Headers(init?.headers)
    // Generate a client-side request ID so timeouts (which return no server
    // request ID) can still be correlated with server logs by the API team.
    // Callers that want to track the ID themselves can pre-set the header.
    if (injectClientRequestId && !headers.has(CLIENT_REQUEST_ID_HEADER)) {
      headers.set(CLIENT_REQUEST_ID_HEADER, randomUUID())
    }
    try {
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      const url = input instanceof Request ? input.url : String(input)
      const id = headers.get(CLIENT_REQUEST_ID_HEADER)
      logForDebugging(
        `[API REQUEST] ${new URL(url).pathname}${id ? ` ${CLIENT_REQUEST_ID_HEADER}=${id}` : ''} source=${source ?? 'unknown'}`,
      )
      if (getMinDebugLogLevel() === 'verbose') {
        logForDebugging(
          `[API REQUEST AUTH] ${jsonStringify(summarizeRequestAuth(headers))}`,
          { level: 'verbose' },
        )
      }
    } catch {
      // never let logging crash the fetch
    }
    const response = await inner(input, { ...init, headers })
    const contentType = response.headers.get('content-type')
    // Byte-level idle timeout for SSE bodies, on the same endpoints that get
    // the client request ID, and for Bedrock event streams when asked for, in
    // either case when the byte watchdog is enabled.
    const isWatchedSSE =
      injectClientRequestId && contentType?.includes('text/event-stream')
    const isWatchedBedrockStream =
      provider === 'bedrock' &&
      contentType?.includes('vnd.amazon.eventstream') &&
      isEnvTruthy(process.env.CLAUDE_ENABLE_BYTE_WATCHDOG_BEDROCK)
    if (
      (isWatchedSSE || isWatchedBedrockStream) &&
      response.body &&
      isByteWatchdogEnabled()
    ) {
      const idleMs = getStreamIdleTimeoutMs()
      const cfRay =
        response.headers.get('cf-ray') ??
        (isWatchedBedrockStream
          ? (response.headers.get('x-amzn-requestid') ?? undefined)
          : undefined)
      // When the last bytes arrived; queryModel reads it to tell a quiet but
      // live stream apart from a stalled one
      const chunkTimes = { lastAt: 0 }
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      const wrapped = new Response(
        withStreamIdleTimeout(response.body, idleMs, cfRay, chunkTimes),
        response,
      )
      // keep the original response's url on the wrapped Response
      Object.defineProperty(wrapped, 'url', { value: response.url })
      Object.defineProperty(wrapped, '_chunkTimes', { value: chunkTimes })
      return wrapped
    }
    return response
  }
}

// What a request authenticates with, for the verbose debug log: only the
// Authorization scheme, plus the anthropic-beta and x-anthropic-* headers
function summarizeRequestAuth(headers: Headers): {
  auth: string
  headers: Record<string, string>
} {
  const authorization = headers.get('authorization')
  const auth = authorization
    ? `${authorization.includes(' ') ? textBefore(authorization, ' ') : '<opaque>'} ***`
    : 'none'
  const anthropicHeaders: Record<string, string> = {}
  headers.forEach((value, name) => {
    if (name === 'anthropic-beta' || name.startsWith('x-anthropic-')) {
      anthropicHeaders[name] = value
    }
  })
  return { auth, headers: anthropicHeaders }
}
