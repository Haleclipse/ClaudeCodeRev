import axios from 'axios'
import isEqual from 'lodash-es/isEqual.js'
import {
  getAnthropicApiKey,
  getClaudeAIOAuthTokens,
  hasProfileScope,
} from 'src/utils/auth.js'
import { z } from 'zod'
import { getGatewayAuth } from '../../bootstrap/state.js'
import { getOauthConfig, OAUTH_BETA_HEADER } from '../../constants/oauth.js'
import {
  type AccountInfo,
  getGlobalConfig,
  saveGlobalConfig,
} from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { getKnownEntrypoint } from '../../utils/entrypoint.js'
import { isExpectedNetworkError } from '../../utils/errors.js'
import { refreshGatewayAuthIfNeeded } from '../../utils/gatewayRefresh.js'
import { withOAuth401Retry } from '../../utils/http.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { logError } from '../../utils/log.js'
import { getModelConfigForId } from '../../utils/model/configs.js'
import {
  getMainLoopModel,
  normalizeModelStringForAPI,
} from '../../utils/model/model.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { getClaudeCodeUserAgent } from '../../utils/userAgent.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../analytics/featureHealth.js'

const bootstrapResponseSchema = lazySchema(() =>
  z.object({
    client_data: z.record(z.unknown()).nullish(),
    additional_model_options: z
      .array(
        z
          .object({
            model: z.string(),
            name: z.string(),
            description: z.string(),
          })
          .transform(({ model, name, description }) => ({
            value: model,
            label: name,
            description,
          })),
      )
      .nullish(),
    // Per-model pricing for models missing from the built-in cost table
    additional_model_costs: z
      .record(
        z
          .object({
            input_tokens: z.number(),
            output_tokens: z.number(),
            prompt_cache_write_tokens: z.number(),
            prompt_cache_read_tokens: z.number(),
            web_search_requests: z.number().nullish(),
          })
          .transform(costs => ({
            inputTokens: costs.input_tokens,
            outputTokens: costs.output_tokens,
            promptCacheWriteTokens: costs.prompt_cache_write_tokens,
            promptCacheReadTokens: costs.prompt_cache_read_tokens,
            webSearchRequests: costs.web_search_requests ?? 0.01,
          })),
      )
      .nullish(),
    oauth_account: z
      .object({
        account_uuid: z.string().nullish(),
        account_email: z.string().nullish(),
        organization_uuid: z.string().nullish(),
        organization_name: z.string().nullish(),
        organization_type: z.string().nullish(),
        organization_rate_limit_tier: z.string().nullish(),
        user_rate_limit_tier: z.string().nullish(),
        seat_tier: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
  }),
)

type BootstrapResponse = z.infer<ReturnType<typeof bootstrapResponseSchema>>

/**
 * Overlay the server's account fields on the stored account, when the response
 * is for that account (or names none).
 */
function mergeOAuthAccount(
  account: AccountInfo | undefined,
  remote: BootstrapResponse['oauth_account'],
): AccountInfo | undefined {
  if (!account || !remote) return account
  if (
    remote.account_uuid != null &&
    remote.account_uuid !== account.accountUuid
  ) {
    return account
  }
  const update: Partial<AccountInfo> = {
    organizationType: remote.organization_type ?? null,
    organizationRateLimitTier: remote.organization_rate_limit_tier ?? null,
    userRateLimitTier: remote.user_rate_limit_tier ?? null,
    seatTier: remote.seat_tier ?? null,
  }
  if (remote.account_email != null) update.emailAddress = remote.account_email
  if (remote.organization_uuid != null) {
    update.organizationUuid = remote.organization_uuid
  }
  if (remote.organization_name != null) {
    update.organizationName = remote.organization_name
  }
  return { ...account, ...update }
}

async function fetchBootstrapAPI(): Promise<BootstrapResponse | null> {
  if (getAPIProvider() === 'gateway') {
    return fetchGatewayBootstrap()
  }

  if (isEssentialTrafficOnly()) {
    logForDebugging('[Bootstrap] Skipped: Nonessential traffic disabled')
    return null
  }

  if (getAPIProvider() !== 'firstParty') {
    logForDebugging('[Bootstrap] Skipped: 3P provider')
    return null
  }

  // OAuth preferred (requires user:profile scope — service-key OAuth tokens
  // lack it and would 403). Fall back to API key auth for console users.
  const apiKey = getAnthropicApiKey()
  const hasUsableOAuth =
    getClaudeAIOAuthTokens()?.accessToken && hasProfileScope()
  if (!hasUsableOAuth && !apiKey) {
    logForDebugging('[Bootstrap] Skipped: no usable OAuth or API key')
    return null
  }

  const endpoint = `${getOauthConfig().BASE_API_URL}/api/claude_cli/bootstrap`

  // withOAuth401Retry handles the refresh-and-retry. API key users fail
  // through on 401 (no refresh mechanism — no OAuth token to pass).
  try {
    return await withOAuth401Retry(async () => {
      // Re-read OAuth each call so the retry picks up the refreshed token.
      const token = getClaudeAIOAuthTokens()?.accessToken
      let authHeaders: Record<string, string>
      if (token && hasProfileScope()) {
        authHeaders = {
          Authorization: `Bearer ${token}`,
          'anthropic-beta': OAUTH_BETA_HEADER,
        }
      } else if (apiKey) {
        authHeaders = { 'x-api-key': apiKey }
      } else {
        logForDebugging('[Bootstrap] No auth available on retry, aborting')
        return null
      }

      logForDebugging('[Bootstrap] Fetching')
      const response = await axios.get<unknown>(endpoint, {
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': getClaudeCodeUserAgent(),
          ...authHeaders,
        },
        params: {
          entrypoint: getKnownEntrypoint(),
          model: normalizeModelStringForAPI(getMainLoopModel()),
        },
        timeout: 5000,
      })
      const parsed = bootstrapResponseSchema().safeParse(response.data)
      if (!parsed.success) {
        logForDebugging(
          `[Bootstrap] Response failed validation: ${parsed.error.message}`,
        )
        logFeatureSad('api_bootstrap_fetch', 'parse_failed')
        return null
      }
      logForDebugging('[Bootstrap] Fetch ok')
      return parsed.data
    })
  } catch (error) {
    logForDebugging(
      `[Bootstrap] Fetch failed: ${axios.isAxiosError(error) ? (error.response?.status ?? error.code) : 'unknown'}`,
    )
    logFeatureBad('api_bootstrap_fetch', 'request_failed')
    throw error
  }
}

/**
 * Fetch bootstrap data from the API and persist to disk cache.
 */
export async function fetchBootstrapData(): Promise<void> {
  try {
    const response = await fetchBootstrapAPI()
    if (!response) return
    logFeatureOk('api_bootstrap_fetch')

    const clientData = response.client_data ?? null
    const additionalModelOptions = response.additional_model_options ?? []
    const additionalModelCosts = response.additional_model_costs ?? {}

    // Only persist if data actually changed — avoids a config write on every startup.
    const config = getGlobalConfig()
    const oauthAccount = mergeOAuthAccount(
      config.oauthAccount,
      response.oauth_account,
    )
    const accountUnchanged = isEqual(oauthAccount, config.oauthAccount)
    if (
      isEqual(config.clientDataCache, clientData) &&
      isEqual(config.additionalModelOptionsCache, additionalModelOptions) &&
      isEqual(config.additionalModelCostsCache, additionalModelCosts) &&
      accountUnchanged
    ) {
      logForDebugging('[Bootstrap] Cache unchanged, skipping write')
      return
    }

    logForDebugging('[Bootstrap] Cache updated, persisting to disk')
    saveGlobalConfig(current => ({
      ...current,
      clientDataCache: clientData,
      additionalModelOptionsCache: additionalModelOptions,
      additionalModelCostsCache: additionalModelCosts,
      oauthAccount: mergeOAuthAccount(
        current.oauthAccount,
        response.oauth_account,
      ),
    }))
  } catch (error) {
    if (isExpectedNetworkError(error)) {
      logForDebugging(`[Bootstrap] fetchBootstrapData failed: ${error}`, {
        level: 'error',
      })
    } else {
      logError(error)
    }
  }
}

const gatewayModelsResponseSchema = lazySchema(() =>
  z.object({
    data: z.array(
      z.object({
        id: z.string(),
        display_name: z.string().nullish(),
        description: z.string().nullish(),
      }),
    ),
  }),
)

// Behind a Cloud gateway the response is the gateway's model list: the ids the
// built-in catalogue does not have, as additional model options
async function fetchGatewayBootstrap(): Promise<BootstrapResponse | null> {
  await refreshGatewayAuthIfNeeded()
  const auth = getGatewayAuth()
  if (!auth) return null

  try {
    const response = await axios.get<unknown>(`${auth.url}/v1/models`, {
      headers: {
        Authorization: `Bearer ${auth.jwt}`,
        'anthropic-version': '2023-06-01',
        'User-Agent': getClaudeCodeUserAgent(),
      },
      params: { limit: 1000 },
      timeout: 5000,
    })
    const parsed = gatewayModelsResponseSchema().safeParse(response.data)
    if (!parsed.success) {
      logForDebugging(
        `[Bootstrap] Gateway /v1/models failed validation: ${parsed.error.message}`,
      )
      return null
    }
    const options = parsed.data.data
      .filter(model => getModelConfigForId(model.id) === null)
      .map(model => ({
        value: model.id,
        label: model.display_name ?? model.id,
        description: model.description ?? '',
      }))
    logForDebugging(
      `[Bootstrap] Gateway /v1/models → ${options.length} custom options`,
    )
    return { additional_model_options: options }
  } catch (error) {
    logForDebugging(
      `[Bootstrap] Gateway /v1/models fetch failed: ${axios.isAxiosError(error) ? (error.response?.status ?? error.code) : 'unknown'}`,
    )
    return null
  }
}
