import axios from 'axios'
import { z } from 'zod'
import { getOauthConfig } from '../../constants/oauth.js'
import { getClaudeAIOAuthTokens } from '../../utils/auth.js'
import { logForDebugging } from '../../utils/debug.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { jsonParse } from '../../utils/slowOperations.js'
import { getOAuthHeaders, prepareApiRequest } from '../../utils/teleport/api.js'
import { logFeatureOk, logFeatureSad } from '../analytics/featureHealth.js'

const UltrareviewPreflightSchema = lazySchema(() =>
  z.object({
    action: z.enum(['proceed', 'confirm', 'blocked']),
    billing_note: z.string().nullable().optional(),
    confirm: z
      .object({
        title: z.string().optional(),
        body: z.string(),
      })
      .nullable()
      .optional(),
    blocked: z
      .object({
        message: z.string(),
        action_url: z.string().nullable(),
        reason: z.string().optional(),
      })
      .nullable()
      .optional(),
  }),
)

export type UltrareviewPreflightResponse = z.infer<
  ReturnType<typeof UltrareviewPreflightSchema>
>

/**
 * Ask the server whether an ultrareview should proceed, needs confirmation,
 * or is blocked. Consume happens server-side at session creation.
 * CLAUDE_CODE_ULTRAREVIEW_PREFLIGHT_FIXTURE, when set, is parsed as the
 * response instead of calling the endpoint. A blocked result (reason `zdr`)
 * when essential-traffic-only mode is active, or (reason `no_oauth_token`)
 * when there is no claude.ai OAuth access token. Null when the endpoint
 * errors or the response doesn't match the schema.
 */
export async function fetchUltrareviewPreflight(): Promise<UltrareviewPreflightResponse | null> {
  const fixture = process.env.CLAUDE_CODE_ULTRAREVIEW_PREFLIGHT_FIXTURE
  if (fixture) {
    const parsed = UltrareviewPreflightSchema().safeParse(jsonParse(fixture))
    return parsed.success ? parsed.data : null
  }
  if (isEssentialTrafficOnly()) {
    return {
      action: 'blocked',
      blocked: {
        message:
          'Ultrareview runs in Claude Code on the web and is unavailable when essential-traffic-only mode is active.',
        action_url: null,
        reason: 'zdr',
      },
    }
  }
  if (!getClaudeAIOAuthTokens()?.accessToken) {
    return {
      action: 'blocked',
      blocked: {
        message:
          'Ultrareview requires a Claude.ai account. Run /login to authenticate.',
        action_url: null,
        reason: 'no_oauth_token',
      },
    }
  }
  try {
    const { accessToken, orgUUID } = await prepareApiRequest()
    const response = await axios.get(
      `${getOauthConfig().BASE_API_URL}/v1/ultrareview/preflight`,
      {
        headers: {
          ...getOAuthHeaders(accessToken),
          'x-organization-uuid': orgUUID,
        },
        timeout: 5000,
      },
    )
    const parsed = UltrareviewPreflightSchema().safeParse(response.data)
    if (!parsed.success) {
      logForDebugging(
        `fetchUltrareviewPreflight schema mismatch: ${parsed.error.message}`,
      )
      logFeatureSad('api_ultrareview_preflight', 'schema_mismatch')
      return null
    }
    logFeatureOk('api_ultrareview_preflight')
    return parsed.data
  } catch (error) {
    logForDebugging(`fetchUltrareviewPreflight failed: ${error}`)
    logFeatureSad('api_ultrareview_preflight', 'request_failed')
    return null
  }
}
