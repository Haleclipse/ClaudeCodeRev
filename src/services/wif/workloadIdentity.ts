// Workload Identity Federation credentials for the CLI, on top of the vendored
// SDK credential chain.
import { logForDebugging } from '../../utils/debug.js'
import { logError } from '../../utils/log.js'
import { defaultCredentials } from './sdkCredentials/credential-chain.js'
import { loadConfig } from './sdkCredentials/credentials.js'
import { TokenCache } from './sdkCredentials/token-cache.js'
import {
  type CredentialResult,
  WorkloadIdentityError,
} from './sdkCredentials/types.js'

export {
  defaultCredentials,
  resolveCredentialsFromConfig,
} from './sdkCredentials/credential-chain.js'
export {
  getCredentialsPath,
  loadConfig,
  loadCredentials,
} from './sdkCredentials/credentials.js'
export { TokenCache } from './sdkCredentials/token-cache.js'
export {
  FEDERATION_BETA_HEADER,
  OAUTH_API_BETA_HEADER,
  WorkloadIdentityError,
} from './sdkCredentials/types.js'
export {
  getWIFPrecedenceSource,
  getWIFStatusLine,
  isWIFActive,
} from './wifDetect.js'

let wifCredentialsPromise: Promise<CredentialResult | null> | undefined
let wifTokenCachePromise: Promise<TokenCache | null> | undefined

export function getWIFCredentials(): Promise<CredentialResult | null> {
  if (wifCredentialsPromise === undefined) {
    wifCredentialsPromise = (async () => {
      const config = await loadConfig()
      if (config?.authentication.type === 'user_oauth') {
        logForDebugging(
          'user_oauth profile detected; not supported in CC (inc-4829)',
          { level: 'error' },
        )
        return null
      }
      const [{ getUserAgent }, { getProxyFetchOptions }] = await Promise.all([
        import('../../utils/http.js'),
        import('../../utils/proxy.js'),
      ])
      return defaultCredentials({
        baseURL: process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
        fetch: (url, init) =>
          fetch(url, {
            ...init,
            ...getProxyFetchOptions({ forAnthropicAPI: true }),
          }),
        userAgent: getUserAgent(),
        onSafetyWarning: message =>
          logForDebugging(message, { level: 'warn' }),
        onCacheWriteError: error =>
          logForDebugging(String(error), { level: 'warn' }),
      })
    })().catch(error => {
      logError(error)
      return null
    })
  }
  return wifCredentialsPromise
}

export function getWIFTokenCache(): Promise<TokenCache | null> {
  wifTokenCachePromise ??= getWIFCredentials().then(credentials => {
    if (credentials === null) return null
    const provider: typeof credentials.provider = async options => {
      try {
        return await credentials.provider(options)
      } catch (error) {
        if (error instanceof WorkloadIdentityError) throw error
        throw new WorkloadIdentityError(
          error instanceof Error ? error.message : String(error),
          null,
        )
      }
    }
    return new TokenCache(provider, error =>
      logForDebugging(String(error), { level: 'warn' }),
    )
  })
  return wifTokenCachePromise
}

export function resetWIFSingletonsForTesting(): void {
  wifCredentialsPromise = undefined
  wifTokenCachePromise = undefined
}
