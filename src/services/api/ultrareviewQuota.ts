import { z } from 'zod'
import { logForDebugging } from '../../utils/debug.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { jsonParse } from '../../utils/slowOperations.js'
import { logFeatureOk, logFeatureSad } from '../analytics/featureHealth.js'
import { firstPartyApi } from '../http/firstParty.js'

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

function blockedPreflight(
  message: string,
  reason: string,
): UltrareviewPreflightResponse {
  return { action: 'blocked', blocked: { message, action_url: null, reason } }
}

/**
 * Ask the server whether an ultrareview should proceed, needs confirmation,
 * or is blocked. Consume happens server-side at session creation.
 * CLAUDE_CODE_ULTRAREVIEW_PREFLIGHT_FIXTURE, when set, is parsed as the
 * response instead of calling the endpoint. A blocked result when the request
 * cannot be sent: reason `zdr` in essential-traffic-only mode,
 * `data_residency` with a third-party provider, `no_oauth_token` without a
 * claude.ai login. Null when the endpoint errors, other auth failures happen
 * or the response doesn't match the schema.
 */
export async function fetchUltrareviewPreflight(): Promise<UltrareviewPreflightResponse | null> {
  const fixture = process.env.CLAUDE_CODE_ULTRAREVIEW_PREFLIGHT_FIXTURE
  if (fixture) {
    const parsed = UltrareviewPreflightSchema().safeParse(jsonParse(fixture))
    return parsed.success ? parsed.data : null
  }
  try {
    const res = await firstPartyApi.get('/v1/ultrareview/preflight', {
      auth: 'teleport-org',
      timeout: 5000,
    })
    if (!res.ok) {
      switch (res.reason) {
        case 'essential-traffic-only':
          return blockedPreflight(
            'Ultrareview runs in Claude Code on the web and is unavailable when essential-traffic-only mode is active.',
            'zdr',
          )
        case 'data-residency':
          return blockedPreflight(
            'Ultrareview runs in Claude Code on the web and is unavailable on third-party providers.',
            'data_residency',
          )
        case 'no-auth':
          if (
            res.detail?.startsWith(
              'Claude Code web sessions require authentication',
            )
          ) {
            return blockedPreflight(
              'Ultrareview requires a Claude.ai account. Run /login to authenticate.',
              'no_oauth_token',
            )
          }
          logForDebugging(
            `fetchUltrareviewPreflight: transient teleport-org auth failure (${res.detail}); failing open`,
          )
          logFeatureSad('api_ultrareview_preflight', 'request_failed')
          return null
      }
    }
    const parsed = UltrareviewPreflightSchema().safeParse(res.data)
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
