// Workload Identity Federation credentials for the CLI, on top of the SDK
// credential chain.
import {
  type AnthropicConfig,
  getCredentialsPath,
  loadConfig,
} from '@anthropic-ai/sdk/core/credentials'
import { resolveCredentialsFromConfig } from '@anthropic-ai/sdk/lib/credentials/credential-chain'
import { TokenCache } from '@anthropic-ai/sdk/lib/credentials/token-cache'
import {
  type CredentialResult,
  WorkloadIdentityError,
  writeCredentialsFileAtomic,
} from '@anthropic-ai/sdk/lib/credentials/types'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import {
  logFeatureBad,
  logFeatureOk,
  withFeatureHealth,
} from '../analytics/featureHealth.js'
import {
  clearWIFPrecedenceSourceCache,
  getWIFPrecedenceSource,
} from './wifDetect.js'
import { withCredentialsLock } from './wifLock.js'

export {
  getCredentialsPath,
  loadConfig,
  loadCredentials,
} from '@anthropic-ai/sdk/core/credentials'
export {
  defaultCredentials,
  resolveCredentialsFromConfig,
} from '@anthropic-ai/sdk/lib/credentials/credential-chain'
export { TokenCache } from '@anthropic-ai/sdk/lib/credentials/token-cache'
export {
  FEDERATION_BETA_HEADER,
  OAUTH_API_BETA_HEADER,
  WorkloadIdentityError,
} from '@anthropic-ai/sdk/lib/credentials/types'
export {
  getWIFAuthType,
  getWIFPrecedenceSource,
  getWIFStatusLine,
  isWIFActive,
} from './wifDetect.js'
export { withCredentialsLock } from './wifLock.js'

let wifCredentialsPromise: Promise<CredentialResult | null> | undefined
let wifTokenCachePromise: Promise<TokenCache | null> | undefined

// Like the SDK's env reader: an empty or blank variable counts as unset
const readEnv = (name: string): string | undefined =>
  process.env[name]?.trim() || undefined

export function getWIFCredentials(): Promise<CredentialResult | null> {
  if (wifCredentialsPromise === undefined) {
    wifCredentialsPromise = withFeatureHealth(
      'wif_credentials_resolve',
      async () => {
        const config = await loadWIFConfig()
        if (config === null) return null
        const credentialsPath =
          getWIFPrecedenceSource() === 'env-quad'
            ? null
            : await getCredentialsPath(config)
        const baseURL = process.env.ANTHROPIC_BASE_URL || config.base_url
        const resolvedConfig = {
          ...config,
          base_url: baseURL,
          ...(config.authentication.credentials_path ||
          credentialsPath === null
            ? {}
            : {
                authentication: {
                  ...config.authentication,
                  credentials_path: credentialsPath,
                },
              }),
        }
        const [{ getUserAgent }, { getProxyFetchOptions }] =
          await Promise.all([
            import('../../utils/http.js'),
            import('../../utils/proxy.js'),
          ])
        const credentials = resolveCredentialsFromConfig(resolvedConfig, {
          baseURL: baseURL || 'https://api.anthropic.com',
          fetch: (url, init) =>
            fetch(url, {
              ...init,
              ...getProxyFetchOptions({
                forAnthropicAPI: true,
                url: String(url),
              }),
              signal: AbortSignal.timeout(10000),
            }),
          userAgent: getUserAgent(),
          onSafetyWarning: message =>
            logForDebugging(message, { level: 'warn' }),
          onCacheWriteError: error =>
            logForDebugging(String(error), { level: 'warn' }),
        })
        if (
          config.authentication.type === 'user_oauth' &&
          credentialsPath
        ) {
          credentials.provider = withCredentialsLock(
            withInvalidGrantCleanup(credentials.provider, credentialsPath),
            credentialsPath,
          )
        }
        return credentials
      },
    ).catch(error => {
      logForDebugging(
        `WIF credential resolution failed: ${errorMessage(error)}`,
        { level: 'error' },
      )
      throw error instanceof WorkloadIdentityError
        ? error
        : new WorkloadIdentityError(errorMessage(error))
    })
  }
  return wifCredentialsPromise
}

export function getWIFTokenCache(): Promise<TokenCache | null> {
  wifTokenCachePromise ??= getWIFCredentials().then(credentials => {
    if (credentials === null) return null
    const provider: typeof credentials.provider = async options => {
      try {
        const token = await credentials.provider(options)
        logFeatureOk('wif_token_exchange')
        return token
      } catch (error) {
        const wifError =
          error instanceof WorkloadIdentityError
            ? error
            : new WorkloadIdentityError(
                error instanceof Error ? error.message : String(error),
                null,
              )
        logFeatureBad(
          'wif_token_exchange',
          getTokenExchangeErrorCode(wifError),
        )
        throw wifError
      }
    }
    return new TokenCache(provider, error =>
      logForDebugging(String(error), { level: 'warn' }),
    )
  })
  return wifTokenCachePromise
}

// When the token endpoint rejects the refresh token of a user_oauth profile
// with invalid_grant, remove it from the credentials file, unless the file
// holds a different one by then. The original error is rethrown either way.
function withInvalidGrantCleanup(
  provider: CredentialResult['provider'],
  credentialsPath: string,
): CredentialResult['provider'] {
  const readCredentials = async () => {
    try {
      const fs = await import('fs')
      return JSON.parse(await fs.promises.readFile(credentialsPath, 'utf-8'))
    } catch {
      return null
    }
  }
  return async options => {
    const previous = await readCredentials()
    const refreshToken = previous?.refresh_token
    try {
      return await provider(options)
    } catch (error) {
      if (
        error instanceof WorkloadIdentityError &&
        (error.statusCode === 400 || error.statusCode === 401) &&
        typeof error.body === 'string' &&
        error.body.includes('"invalid_grant"') &&
        typeof refreshToken === 'string' &&
        refreshToken
      ) {
        try {
          const current = await readCredentials()
          if (current && current.refresh_token === refreshToken) {
            const { logEvent } = await import('../analytics/index.js')
            await writeCredentialsFileAtomic(credentialsPath, {
              ...current,
              refresh_token: undefined,
            })
            logEvent('tengu_wif_user_oauth_refresh_token_cleared', {})
          }
        } catch (cleanupError) {
          logError(cleanupError)
        }
      }
      throw error
    }
  }
}

// Error code of a failed token exchange
function getTokenExchangeErrorCode(error: WorkloadIdentityError): string {
  if (
    typeof error.body === 'string' &&
    error.body.includes('"invalid_grant"')
  ) {
    return 'invalid_grant'
  }
  if (typeof error.statusCode === 'number') {
    if (error.statusCode >= 500) return 'http_5xx'
    if (error.statusCode >= 400) return 'http_4xx'
  }
  const message = error.message.toLowerCase()
  if (message.includes('parse') || message.includes('json')) {
    return 'parse_failed'
  }
  return 'network_error'
}

export function resetWIFSingletonsForTesting(): void {
  wifCredentialsPromise = undefined
  wifTokenCachePromise = undefined
  clearWIFPrecedenceSourceCache()
}

// The env-quad source builds its config from the environment alone; other
// sources read the profile files.
async function loadWIFConfig(): Promise<AnthropicConfig | null> {
  if (getWIFPrecedenceSource() === 'env-quad') {
    const federationRuleId = readEnv('ANTHROPIC_FEDERATION_RULE_ID')
    const organizationId = readEnv('ANTHROPIC_ORGANIZATION_ID')
    if (federationRuleId && organizationId) {
      const identityTokenFile = readEnv('ANTHROPIC_IDENTITY_TOKEN_FILE')
      return {
        organization_id: organizationId,
        workspace_id: readEnv('ANTHROPIC_WORKSPACE_ID'),
        base_url: readEnv('ANTHROPIC_BASE_URL'),
        authentication: {
          type: 'oidc_federation',
          federation_rule_id: federationRuleId,
          service_account_id: readEnv('ANTHROPIC_SERVICE_ACCOUNT_ID'),
          identity_token: identityTokenFile
            ? { source: 'file', path: identityTokenFile }
            : undefined,
          scope: readEnv('ANTHROPIC_SCOPE'),
        },
      }
    }
  }
  return loadConfig()
}
