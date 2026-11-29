import axios from 'axios'
import { z } from 'zod'
import { getOauthConfig } from '../../constants/oauth.js'
import { isClaudeAISubscriber } from '../../utils/auth.js'
import { logForDebugging } from '../../utils/debug.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { jsonParse } from '../../utils/slowOperations.js'
import { getOAuthHeaders, prepareApiRequest } from '../../utils/teleport/api.js'

const UltrareviewPreflightSchema = lazySchema(() =>
  z.object({
    action: z.enum(['proceed', 'confirm', 'blocked']),
    billing_note: z.string().nullable().optional(),
    confirm: z
      .object({
        title: z.string(),
        body: z.string(),
      })
      .nullable()
      .optional(),
    blocked: z
      .object({
        message: z.string(),
        action_url: z.string().nullable(),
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
 * response instead of calling the endpoint. Null when nonessential traffic is
 * disabled, not a subscriber, the endpoint errors, or the response doesn't
 * match the schema.
 */
export async function fetchUltrareviewPreflight(): Promise<UltrareviewPreflightResponse | null> {
  const fixture = process.env.CLAUDE_CODE_ULTRAREVIEW_PREFLIGHT_FIXTURE
  if (fixture) {
    const parsed = UltrareviewPreflightSchema().safeParse(jsonParse(fixture))
    return parsed.success ? parsed.data : null
  }
  if (isEssentialTrafficOnly() || !isClaudeAISubscriber()) return null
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
      return null
    }
    return parsed.data
  } catch (error) {
    logForDebugging(`fetchUltrareviewPreflight failed: ${error}`)
    return null
  }
}
