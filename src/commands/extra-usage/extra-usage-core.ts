import axios from 'axios'
import {
  checkAdminRequestEligibility,
  createAdminRequest,
  getMyAdminRequests,
} from '../../services/api/adminRequests.js'
import { type ExtraUsage, fetchUtilization } from '../../services/api/usage.js'
import { getSubscriptionType } from '../../utils/auth.js'
import { hasClaudeAiBillingAccess } from '../../utils/billing.js'
import { openBrowser } from '../../utils/browser.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage, isExpectedNetworkError } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'

type ExtraUsageResult =
  | { type: 'message'; value: string }
  | { type: 'browser-opened'; url: string; opened: boolean }

/** The message the server sent along with a 4xx response, if there is one. */
function getServerErrorMessage(error: unknown): string | null {
  if (!axios.isAxiosError(error)) return null
  const status = error.response?.status
  if (typeof status !== 'number' || status >= 500) return null
  const data = error.response?.data
  if (!data || typeof data !== 'object') return null
  const body = data as Record<string, unknown>
  const nested = body.error
  if (nested && typeof nested === 'object') {
    const message = (nested as { message?: unknown }).message
    if (typeof message === 'string' && message.length > 0) return message
  }
  for (const key of ['message', 'detail']) {
    const value = body[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

export async function runExtraUsage(
  options: { openInBrowser: boolean } = { openInBrowser: true },
): Promise<ExtraUsageResult> {
  const subscriptionType = getSubscriptionType()
  const isTeamOrEnterprise =
    subscriptionType === 'team' || subscriptionType === 'enterprise'
  const hasBillingAccess = hasClaudeAiBillingAccess()

  if (!hasBillingAccess && isTeamOrEnterprise) {
    // Mirror apps/claude-ai useHasUnlimitedOverage(): if overage is enabled
    // with no monthly cap, there is nothing to request. On fetch error, fall
    // through and let the user ask (matching web's "err toward show" behavior).
    let extraUsage: ExtraUsage | null | undefined
    try {
      const utilization = await fetchUtilization()
      extraUsage = utilization?.extra_usage
    } catch (error) {
      logForDebugging(
        `extra-usage: fetchUtilization failed, falling through to ask user: ${error}`,
        { level: 'error' },
      )
    }

    if (extraUsage?.is_enabled && extraUsage.monthly_limit === null) {
      return {
        type: 'message',
        value:
          'Your organization already has unlimited extra usage. No request needed.',
      }
    }

    try {
      const eligibility = await checkAdminRequestEligibility('limit_increase')
      if (eligibility?.is_allowed === false) {
        return {
          type: 'message',
          value: 'Please contact your admin to manage extra usage settings.',
        }
      }
    } catch (error) {
      logForDebugging(`Extra usage eligibility check failed: ${error}`, {
        level: 'error',
      })
      // If eligibility check fails, continue — the create endpoint will enforce if necessary
    }

    try {
      const pendingOrDismissedRequests = await getMyAdminRequests(
        'limit_increase',
        ['pending', 'dismissed'],
      )
      if (pendingOrDismissedRequests && pendingOrDismissedRequests.length > 0) {
        return {
          type: 'message',
          value:
            'You have already submitted a request for extra usage to your admin.',
        }
      }
    } catch (error) {
      logForDebugging(`Failed to fetch pending admin requests: ${error}`, {
        level: 'error',
      })
      // Fall through to creating a new request below
    }

    try {
      await createAdminRequest({
        request_type: 'limit_increase',
        details: null,
      })
      return {
        type: 'message',
        value: extraUsage?.is_enabled
          ? 'Request sent to your admin to increase extra usage.'
          : 'Request sent to your admin to enable extra usage.',
      }
    } catch (error) {
      const serverMessage = getServerErrorMessage(error)
      if (
        isExpectedNetworkError(error, e => getServerErrorMessage(e) !== null)
      ) {
        logForDebugging(
          `Admin request rejected: ${serverMessage ?? errorMessage(error)}`,
          { level: 'error' },
        )
      } else {
        logError(error as Error)
      }
      if (serverMessage) {
        return { type: 'message', value: serverMessage }
      }
      // Fall through to generic message below
    }

    return {
      type: 'message',
      value: 'Please contact your admin to manage extra usage settings.',
    }
  }

  const url = isTeamOrEnterprise
    ? 'https://claude.ai/admin-settings/usage'
    : 'https://claude.ai/settings/usage'

  if (!options.openInBrowser) {
    return { type: 'browser-opened', url, opened: false }
  }

  try {
    const opened = await openBrowser(url)
    return { type: 'browser-opened', url, opened }
  } catch (error) {
    logForDebugging(`Failed to open browser for ${url}: ${error}`, {
      level: 'error',
    })
    return {
      type: 'message',
      value: `Failed to open browser. Please visit ${url} to manage extra usage.`,
    }
  }
}
