import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import {
  errorMessage,
  isExpectedNetworkError,
} from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { logFeatureBad, logFeatureOk } from '../analytics/featureHealth.js'
import { firstPartyApi } from '../http/firstParty.js'

/**
 * Fetch the user's first Claude Code token date and store in config.
 * This is called after successful login to cache when they started using Claude Code.
 */
export async function fetchAndStoreClaudeCodeFirstTokenDate(): Promise<void> {
  try {
    const config = getGlobalConfig()

    if (config.claudeCodeFirstTokenDate !== undefined) {
      logFeatureOk('api_first_token_date_fetch')
      return
    }

    const res = await firstPartyApi.get<{ first_token_date?: string | null }>(
      '/api/organization/claude_code_first_token_date',
      { auth: 'async', timeout: 10000 },
    )
    if (!res.ok) {
      if (res.reason === 'no-auth') {
        logForDebugging(
          `Failed to get auth headers for first-token-date fetch: ${res.detail}`,
          { level: 'error' },
        )
        logFeatureBad('api_first_token_date_fetch', 'request_failed')
      }
      return
    }

    const firstTokenDate = res.data?.first_token_date ?? null

    // Validate the date if it's not null
    if (firstTokenDate !== null) {
      const dateTime = new Date(firstTokenDate).getTime()
      if (isNaN(dateTime)) {
        logError(
          new Error(
            `Received invalid first_token_date from API: ${firstTokenDate}`,
          ),
        )
        logFeatureBad('api_first_token_date_fetch', 'invalid_date')
        // Don't save invalid dates
        return
      }
    }

    saveGlobalConfig(current => ({
      ...current,
      claudeCodeFirstTokenDate: firstTokenDate,
    }))
    logFeatureOk('api_first_token_date_fetch')
  } catch (error) {
    if (isExpectedNetworkError(error)) {
      logForDebugging(
        `Failed to fetch first token date: ${errorMessage(error)}`,
        { level: 'error' },
      )
    } else {
      logError(error)
    }
    logFeatureBad('api_first_token_date_fetch', 'request_failed')
  }
}
