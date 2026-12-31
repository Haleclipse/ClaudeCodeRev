/* eslint-disable custom-rules/no-process-exit -- CLI subcommand handler intentionally exits */

import React from 'react'
import { createInterface } from 'readline'
import {
  getOauthTokenFromFd,
  setOauthTokenFromFd,
} from '../../bootstrap/state.js'
import {
  clearAuthRelatedCaches,
  performLogout,
} from '../../commands/logout/logout.js'
import { LONG_LIVED_OAUTH_TOKEN_TTL_SECONDS } from '../../constants/oauth.js'
import type { Root } from '../../ink.js'
import { Text } from '../../ink.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { getSSLErrorHint } from '../../services/api/errorUtils.js'
import { fetchAndStoreClaudeCodeFirstTokenDate } from '../../services/api/firstTokenDate.js'
import {
  createAndStoreApiKey,
  fetchAndStoreUserRoles,
  refreshOAuthToken,
  shouldUseClaudeAIAuth,
  storeOAuthAccountInfo,
} from '../../services/oauth/client.js'
import { getOauthProfileFromOauthToken } from '../../services/oauth/getOauthProfile.js'
import { OAuthService } from '../../services/oauth/index.js'
import type { OAuthTokens } from '../../services/oauth/types.js'
import {
  clearOAuthTokenCache,
  getAnthropicApiKeyWithSource,
  getAuthTokenSource,
  getOauthAccountInfo,
  getSubscriptionType,
  isUsing3PServices,
  saveOAuthTokensIfNeeded,
  validateForceLoginOrg,
} from '../../utils/auth.js'
import { saveGlobalConfig } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { isRunningOnHomespace } from '../../utils/envUtils.js'
import { errorMessage, isExpectedNetworkError } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { getInitialSettings } from '../../utils/settings/settings.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { RenderOnceAndExit } from '../../utils/staticRender.js'
import {
  buildAccountProperties,
  buildAPIProviderProperties,
} from '../../utils/status.js'
import { logAuthEvent } from '../../utils/telemetry/events.js'

/**
 * Shared post-token-acquisition logic. Saves tokens, fetches profile/roles,
 * and sets up the local auth state.
 */
export async function installOAuthTokens(tokens: OAuthTokens): Promise<void> {
  // Clear old state before saving new credentials
  await performLogout({
    clearOnboarding: false,
    preserveInProcessTokens: true,
  })

  // Reuse pre-fetched profile if available, otherwise fetch fresh
  const profile =
    tokens.profile ?? (await getOauthProfileFromOauthToken(tokens.accessToken))
  if (profile) {
    storeOAuthAccountInfo({
      accountUuid: profile.account.uuid,
      emailAddress: profile.account.email,
      organizationUuid: profile.organization.uuid,
      displayName: profile.account.display_name || undefined,
      hasExtraUsageEnabled:
        profile.organization.has_extra_usage_enabled ?? undefined,
      billingType: profile.organization.billing_type ?? undefined,
      subscriptionCreatedAt:
        profile.organization.subscription_created_at ?? undefined,
      accountCreatedAt: profile.account.created_at,
      ccOnboardingFlags: profile.organization.cc_onboarding_flags ?? {},
      claudeCodeTrialEndsAt:
        profile.organization.claude_code_trial_ends_at ?? null,
      claudeCodeTrialDurationDays:
        profile.organization.claude_code_trial_duration_days ?? null,
      seatTier: profile.organization.seat_tier ?? null,
    })
  } else if (tokens.tokenAccount) {
    // Fallback to token exchange account data when profile endpoint fails
    storeOAuthAccountInfo({
      accountUuid: tokens.tokenAccount.uuid,
      emailAddress: tokens.tokenAccount.emailAddress,
      organizationUuid: tokens.tokenAccount.organizationUuid,
    })
  }

  logAuthEvent({ action: 'login', success: true, authMethod: 'oauth' })

  const storageResult = await saveOAuthTokensIfNeeded(tokens)
  clearOAuthTokenCache()
  // A token injected at launch is read ahead of stored credentials, so drop it
  // for the new login to take effect in this process; if saving failed,
  // overwrite it with the new token instead
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    if (storageResult.success) {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    } else {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = tokens.accessToken
    }
  }
  if (getOauthTokenFromFd()) {
    setOauthTokenFromFd(storageResult.success ? null : tokens.accessToken)
  }

  if (storageResult.warning) {
    logEvent('tengu_oauth_storage_warning', {
      warning:
        storageResult.warning as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  }

  // Roles and first-token-date may fail for limited-scope tokens (e.g.
  // inference-only from setup-token). They're not required for core auth.
  await fetchAndStoreUserRoles(tokens.accessToken).catch(err =>
    logForDebugging(String(err), { level: 'error' }),
  )

  if (shouldUseClaudeAIAuth(tokens.scopes)) {
    await fetchAndStoreClaudeCodeFirstTokenDate().catch(err =>
      logForDebugging(String(err), { level: 'error' }),
    )
  } else {
    // API key creation is critical for Console users — let it throw.
    const apiKey = await createAndStoreApiKey(tokens.accessToken)
    if (!apiKey) {
      throw new Error(
        'Unable to create API key. The server accepted the request but did not return a key.',
      )
    }
  }

  await clearAuthRelatedCaches()
}

export async function authLogin({
  email,
  sso,
  console: useConsole,
  claudeai,
}: {
  email?: string
  sso?: boolean
  console?: boolean
  claudeai?: boolean
}): Promise<void> {
  if (useConsole && claudeai) {
    process.stderr.write(
      'Error: --console and --claudeai cannot be used together.\n',
    )
    process.exit(1)
  }

  const settings = getInitialSettings()
  // forceLoginMethod is a hard constraint (enterprise setting) — matches ConsoleOAuthFlow behavior.
  // Without it, --console selects Console; --claudeai (or no flag) selects claude.ai.
  const loginWithClaudeAi = settings.forceLoginMethod
    ? settings.forceLoginMethod === 'claudeai'
    : !useConsole
  // Arrays (multiple permitted orgs) can't pre-select one; validated after login
  const orgUUID =
    typeof settings.forceLoginOrgUUID === 'string'
      ? settings.forceLoginOrgUUID
      : undefined

  // Fast path: if a refresh token is provided via env var, skip the browser
  // OAuth flow and exchange it directly for tokens.
  const envRefreshToken = process.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN
  if (envRefreshToken) {
    const envScopes = process.env.CLAUDE_CODE_OAUTH_SCOPES
    if (!envScopes) {
      process.stderr.write(
        'CLAUDE_CODE_OAUTH_SCOPES is required when using CLAUDE_CODE_OAUTH_REFRESH_TOKEN.\n' +
          'Set it to the space-separated scopes the refresh token was issued with\n' +
          '(e.g. "user:inference" or "user:profile user:inference user:sessions:claude_code user:mcp_servers").\n',
      )
      process.exit(1)
    }

    const scopes = envScopes.split(/\s+/).filter(Boolean)

    try {
      logEvent('tengu_login_from_refresh_token', {})

      const tokens = await refreshOAuthToken(envRefreshToken, {
        scopes,
        expiresIn: LONG_LIVED_OAUTH_TOKEN_TTL_SECONDS,
        clientId: process.env.CLAUDE_CODE_OAUTH_CLIENT_ID || undefined,
      })
      await installOAuthTokens(tokens)

      const orgResult = await validateForceLoginOrg()
      if (!orgResult.valid) {
        logFeatureBad('cli_auth_login', 'cli_auth_login_org_not_allowed')
        process.stderr.write(orgResult.message + '\n')
        process.exit(1)
      }

      // Mark onboarding complete — interactive paths handle this via
      // the Onboarding component, but the env var path skips it.
      saveGlobalConfig(current => {
        if (current.hasCompletedOnboarding) return current
        return { ...current, hasCompletedOnboarding: true }
      })

      logEvent('tengu_oauth_success', {
        loginWithClaudeAi: shouldUseClaudeAIAuth(tokens.scopes),
      })
      logFeatureOk('cli_auth_login')
      process.stdout.write('Login successful.\n')
      process.exit(0)
    } catch (err) {
      logFeatureBad('cli_auth_login', 'cli_auth_login_refresh_token_failed')
      if (isExpectedNetworkError(err)) {
        logForDebugging(`Login from refresh token failed: ${errorMessage(err)}`, {
          level: 'error',
        })
      } else {
        logError(err)
      }
      const sslHint = getSSLErrorHint(err)
      process.stderr.write(
        `Login failed: ${errorMessage(err)}\n${sslHint ? sslHint + '\n' : ''}`,
      )
      process.exit(1)
    }
  }

  const resolvedLoginMethod = sso ? 'sso' : undefined

  const oauthService = new OAuthService()
  // An authorization code pasted as "code#state" completes the flow when it
  // arrives before the local callback does
  const rl = createInterface({ input: process.stdin })
  rl.on('line', line => {
    const [authorizationCode, state] = line.trim().split('#')
    if (!authorizationCode || !state) {
      process.stderr.write(
        'Invalid code. Please make sure the full code was copied.\n',
      )
      return
    }
    logEvent('tengu_oauth_manual_entry', {})
    oauthService.handleManualAuthCodeInput({ authorizationCode, state })
  })

  try {
    logEvent('tengu_oauth_flow_start', { loginWithClaudeAi })

    const result = await oauthService.startOAuthFlow(
      async url => {
        process.stdout.write('Opening browser to sign in…\n')
        process.stdout.write(`If the browser didn't open, visit: ${url}\n`)
        process.stdout.write('Paste code here if prompted > ')
      },
      {
        loginWithClaudeAi,
        loginHint: email,
        loginMethod: resolvedLoginMethod,
        orgUUID,
      },
    )

    await installOAuthTokens(result)

    const orgResult = await validateForceLoginOrg()
    if (!orgResult.valid) {
      logFeatureBad('cli_auth_login', 'cli_auth_login_org_not_allowed')
      process.stderr.write(orgResult.message + '\n')
      process.exit(1)
    }

    logEvent('tengu_oauth_success', { loginWithClaudeAi })
    logFeatureOk('cli_auth_login')

    process.stdout.write('Login successful.\n')
    process.exit(0)
  } catch (err) {
    logFeatureBad('cli_auth_login', 'cli_auth_login_oauth_flow_failed')
    if (isExpectedNetworkError(err)) {
      logForDebugging(`OAuth login failed: ${errorMessage(err)}`, {
        level: 'error',
      })
    } else {
      logError(err)
    }
    const sslHint = getSSLErrorHint(err)
    process.stderr.write(
      `Login failed: ${errorMessage(err)}\n${sslHint ? sslHint + '\n' : ''}`,
    )
    process.exit(1)
  } finally {
    rl.close()
    oauthService.cleanup()
  }
}

export async function authStatus(
  root: Root,
  opts: {
    json?: boolean
    text?: boolean
  },
): Promise<void> {
  const { source: authTokenSource, hasToken } = getAuthTokenSource()
  const { source: apiKeySource } = getAnthropicApiKeyWithSource()
  const hasApiKeyEnvVar =
    !!process.env.ANTHROPIC_API_KEY && !isRunningOnHomespace()
  const oauthAccount = getOauthAccountInfo()
  const subscriptionType = getSubscriptionType()
  const using3P = isUsing3PServices()
  const loggedIn =
    hasToken || apiKeySource !== 'none' || hasApiKeyEnvVar || using3P

  // Determine auth method
  let authMethod: string = 'none'
  if (using3P) {
    authMethod = 'third_party'
  } else if (authTokenSource === 'claude.ai') {
    authMethod = 'claude.ai'
  } else if (authTokenSource === 'apiKeyHelper') {
    authMethod = 'api_key_helper'
  } else if (authTokenSource !== 'none') {
    authMethod = 'oauth_token'
  } else if (apiKeySource === 'ANTHROPIC_API_KEY' || hasApiKeyEnvVar) {
    authMethod = 'api_key'
  } else if (apiKeySource === '/login managed key') {
    authMethod = 'claude.ai'
  }

  let content: React.ReactNode
  if (opts.text) {
    const properties = [
      ...buildAccountProperties(),
      ...buildAPIProviderProperties(),
    ]
    const lines: string[] = []
    for (const prop of properties) {
      const value =
        typeof prop.value === 'string'
          ? prop.value
          : Array.isArray(prop.value)
            ? prop.value.join(', ')
            : null
      if (value === null || value === 'none') {
        continue
      }
      lines.push(prop.label ? `${prop.label}: ${value}` : value)
    }
    if (lines.length === 0 && hasApiKeyEnvVar) {
      lines.push('API key: ANTHROPIC_API_KEY')
    }
    if (!loggedIn) {
      lines.push('Not logged in. Run claude auth login to authenticate.')
    }
    content = React.createElement(Text, null, lines.join('\n'))
  } else {
    const apiProvider = getAPIProvider()
    const resolvedApiKeySource =
      apiKeySource !== 'none'
        ? apiKeySource
        : hasApiKeyEnvVar
          ? 'ANTHROPIC_API_KEY'
          : null
    const output: Record<string, string | boolean | null> = {
      loggedIn,
      authMethod,
      apiProvider,
    }
    if (resolvedApiKeySource) {
      output.apiKeySource = resolvedApiKeySource
    }
    if (authMethod === 'claude.ai') {
      output.email = oauthAccount?.emailAddress ?? null
      output.orgId = oauthAccount?.organizationUuid ?? null
      output.orgName = oauthAccount?.organizationName ?? null
      output.subscriptionType = subscriptionType ?? null
    }

    content = React.createElement(Text, null, jsonStringify(output, null, 2))
  }
  logFeatureOk('cli_auth_status')
  root.render(React.createElement(RenderOnceAndExit, null, content))
  await root.waitUntilExit()
  process.exit(loggedIn ? 0 : 1)
}

export async function authLogout(root: Root): Promise<void> {
  try {
    await performLogout({ clearOnboarding: false })
  } catch (error) {
    logFeatureBad('cli_auth_logout', 'cli_auth_logout_failed')
    logError(error)
    process.stderr.write(`Logout failed: ${errorMessage(error)}\n`)
    process.exit(1)
  }
  logFeatureOk('cli_auth_logout')
  root.render(
    React.createElement(
      RenderOnceAndExit,
      null,
      React.createElement(
        Text,
        null,
        'Successfully logged out from your Anthropic account.',
      ),
    ),
  )
  await root.waitUntilExit()
}
