import {
  getClaudeAIOAuthTokens,
  hasProfileScope,
  isClaudeAISubscriber,
} from '../../utils/auth.js'
import { logForDebugging } from '../../utils/debug.js'
import { withOAuth401Retry } from '../../utils/http.js'
import { withFeatureHealth } from '../analytics/featureHealth.js'
import { firstPartyApi } from '../http/firstParty.js'
import { isOAuthTokenExpired } from '../oauth/client.js'

export type RateLimit = {
  utilization: number | null // a percentage from 0 to 100
  resets_at: string | null // ISO 8601 timestamp
}

export type ExtraUsage = {
  is_enabled: boolean
  monthly_limit: number | null
  used_credits: number | null
  utilization: number | null
  currency?: string | null
}

export type Utilization = {
  five_hour?: RateLimit | null
  seven_day?: RateLimit | null
  seven_day_oauth_apps?: RateLimit | null
  seven_day_opus?: RateLimit | null
  seven_day_sonnet?: RateLimit | null
  extra_usage?: ExtraUsage | null
}

export async function fetchUtilization(): Promise<Utilization | null> {
  return withFeatureHealth('api_usage_fetch', async () => {
    if (!isClaudeAISubscriber() || !hasProfileScope()) {
      return {}
    }

    // Skip API call if OAuth token is expired to avoid 401 errors
    const tokens = getClaudeAIOAuthTokens()
    if (tokens && isOAuthTokenExpired(tokens.expiresAt)) {
      return null
    }

    let attempts = 0
    // Auth headers are read anew on each attempt
    const response = await withOAuth401Retry(async () => {
      attempts++
      logForDebugging(
        `fetchUtilization: GET /api/oauth/usage (attempt ${attempts})`,
      )
      const result = await firstPartyApi.get<Utilization>('/api/oauth/usage', {
        timeout: 5000, // 5 second timeout
        headers: {
          'Content-Type': 'application/json',
        },
      })
      if (!result.ok) {
        throw new Error(
          `Auth error: ${result.reason === 'no-auth' ? result.detail : result.reason}`,
        )
      }
      return result
    })
    logForDebugging(
      `fetchUtilization: 200 after ${attempts} attempt(s)${attempts > 1 ? ' (401→refresh→retry succeeded)' : ''}`,
    )

    return response.data
  })
}
