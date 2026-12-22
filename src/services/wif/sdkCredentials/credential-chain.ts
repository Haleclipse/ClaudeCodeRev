// Vendored from the Anthropic TypeScript SDK: builds a token provider from the
// active profile.
import {
  CREDENTIALS_VERSION,
  getCredentialsPath,
  loadConfig,
} from './credentials.js'
import {
  identityTokenFromFile,
  identityTokenFromValue,
} from './identity-token.js'
import { oidcFederationProvider } from './oidc-federation.js'
import { nowAsSeconds, readEnv } from './runtime.js'
import {
  type AccessTokenProvider,
  type AuthenticationConfig,
  checkCredentialsFileSafety,
  type CredentialResolverOptions,
  type CredentialResult,
  type CredentialsConfig,
  type IdentityTokenProvider,
  MANDATORY_REFRESH_THRESHOLD_IN_SECONDS,
  WorkloadIdentityError,
  writeCredentialsFileAtomic,
} from './types.js'
import { userOAuthProvider } from './user-oauth.js'

export function resolveCredentialsFromConfig(
  config: CredentialsConfig,
  options: CredentialResolverOptions,
): CredentialResult {
  const credentialsPath = config.authentication.credentials_path ?? null
  const baseURL = (config.base_url || options.baseURL).replace(/\/+$/, '')
  const provider = buildProvider(config, credentialsPath, baseURL, options)
  const extraHeaders: Record<string, string> = {}
  if (config.workspace_id && config.authentication.type === 'user_oauth') {
    extraHeaders['anthropic-workspace-id'] = config.workspace_id
  }
  return { provider, extraHeaders, baseURL: config.base_url || undefined }
}

export async function defaultCredentials(
  options: CredentialResolverOptions,
): Promise<CredentialResult | null> {
  const config = await loadConfig()
  if (!config) return null
  const configWithPath = config.authentication.credentials_path
    ? config
    : {
        ...config,
        authentication: {
          ...config.authentication,
          credentials_path: (await getCredentialsPath(config)) ?? undefined,
        },
      }
  return resolveCredentialsFromConfig(configWithPath, options)
}

function buildProvider(
  config: CredentialsConfig,
  credentialsPath: string | null,
  baseURL: string,
  options: CredentialResolverOptions,
): AccessTokenProvider {
  switch (config.authentication.type) {
    case 'oidc_federation': {
      const authentication = config.authentication
      const identityTokenProvider =
        resolveIdentityTokenProvider(authentication)
      if (!identityTokenProvider) {
        throw new WorkloadIdentityError(
          'oidc_federation config requires an identity token (set authentication.identity_token, ANTHROPIC_IDENTITY_TOKEN_FILE, or ANTHROPIC_IDENTITY_TOKEN)',
        )
      }
      if (!authentication.federation_rule_id) {
        throw new WorkloadIdentityError(
          "oidc_federation config requires 'federation_rule_id'. Set it in authentication.federation_rule_id in your profile, or via ANTHROPIC_FEDERATION_RULE_ID (profile takes precedence).",
        )
      }
      if (!config.organization_id) {
        throw new WorkloadIdentityError(
          'oidc_federation config requires organization_id (set ANTHROPIC_ORGANIZATION_ID or config.organization_id)',
        )
      }
      const provider = oidcFederationProvider({
        identityTokenProvider,
        federationRuleId: authentication.federation_rule_id,
        organizationId: config.organization_id,
        serviceAccountId: authentication.service_account_id,
        baseURL,
        fetch: options.fetch,
        userAgent: options.userAgent,
      })
      if (credentialsPath) {
        return cachedProvider(
          provider,
          credentialsPath,
          options.onCacheWriteError,
          options.onSafetyWarning,
        )
      }
      return provider
    }
    case 'user_oauth': {
      if (!credentialsPath) {
        throw new WorkloadIdentityError(
          'user_oauth config requires authentication.credentials_path (or load via a profile so it defaults to <config_dir>/credentials/<profile>.json)',
        )
      }
      return userOAuthProvider({
        credentialsPath,
        clientId: config.authentication.client_id,
        baseURL,
        fetch: options.fetch,
        userAgent: options.userAgent,
        onSafetyWarning: options.onSafetyWarning,
      })
    }
    default: {
      const type = config.authentication.type
      throw new WorkloadIdentityError(
        `authentication.type "${type}" is not a known authentication type`,
      )
    }
  }
}

function resolveIdentityTokenProvider(
  authentication: AuthenticationConfig,
): IdentityTokenProvider | null {
  if (authentication.identity_token) {
    const source = authentication.identity_token.source
    if (source !== 'file') {
      throw new WorkloadIdentityError(
        `identity_token.source "${source}" is not supported by this SDK version (only "file")`,
      )
    }
    if (!authentication.identity_token.path) {
      throw new WorkloadIdentityError(
        'identity_token.source "file" requires a non-empty path',
      )
    }
    return identityTokenFromFile(authentication.identity_token.path)
  }
  const tokenFile = readEnv('ANTHROPIC_IDENTITY_TOKEN_FILE')
  if (tokenFile) return identityTokenFromFile(tokenFile)
  const token = readEnv('ANTHROPIC_IDENTITY_TOKEN')
  if (token) return identityTokenFromValue(token)
  return null
}

function cachedProvider(
  provider: AccessTokenProvider,
  credentialsPath: string,
  onCacheWriteError: ((error: unknown) => void) | undefined,
  onSafetyWarning: ((message: string) => void) | undefined,
): AccessTokenProvider {
  return async options => {
    const fs = await import('fs')
    await checkCredentialsFileSafety(credentialsPath, onSafetyWarning)
    let existing
    try {
      const content = await fs.promises.readFile(credentialsPath, 'utf-8')
      existing = JSON.parse(content)
      const accessToken = existing?.access_token
      if (accessToken && !options?.forceRefresh) {
        const expiresAt = existing?.expires_at
        if (
          expiresAt == null ||
          nowAsSeconds() < expiresAt - MANDATORY_REFRESH_THRESHOLD_IN_SECONDS
        ) {
          return { token: accessToken, expiresAt: expiresAt ?? null }
        }
      }
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException)?.code !== 'ENOENT' &&
        !(error instanceof SyntaxError)
      ) {
        onCacheWriteError?.(error)
      }
    }
    const result = await provider(options)
    try {
      await writeCredentialsFileAtomic(credentialsPath, {
        ...(existing ?? {}),
        version: CREDENTIALS_VERSION,
        type: 'oauth_token',
        access_token: result.token,
        expires_at: result.expiresAt,
      })
    } catch (error) {
      onCacheWriteError?.(error)
    }
    return result
  }
}
