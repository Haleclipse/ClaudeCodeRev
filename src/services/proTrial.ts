/**
 * The Claude Code trial included with the Pro plan: its state, starting it,
 * and the labels shown for it.
 */
import { getOauthAccountInfo, getSubscriptionType } from '../utils/auth.js'
import { getGlobalConfig, saveGlobalConfig } from '../utils/config.js'
import { logForDebugging } from '../utils/debug.js'
import { logError } from '../utils/log.js'
import { withFeatureHealth } from './analytics/featureHealth.js'
import { firstPartyApi } from './http/firstParty.js'
import {
  getMockProTrialState,
  setMockProTrialState,
} from './mockRateLimits.js'

export type ProTrialState = {
  status: 'ineligible' | 'not_started' | 'active' | 'expired'
  daysRemaining: number | null
}

/** Length of a mocked trial. */
export const PRO_TRIAL_FALLBACK_DAYS = 14

const INELIGIBLE: ProTrialState = {
  status: 'ineligible',
  daysRemaining: null,
}

export function getProTrialDurationDays(): number | null {
  return getOauthAccountInfo()?.claudeCodeTrialDurationDays ?? null
}

/**
 * Pro subscribers whose account carries the `e10` onboarding flag are
 * eligible; the trial end date is the one cached on the account.
 */
export function getProTrialState(): ProTrialState {
  const mock = getMockProTrialState()
  if (mock) return computeTrialState(true, mock.endsAt)

  const account = getOauthAccountInfo()
  if (!account || getSubscriptionType() !== 'pro') return INELIGIBLE
  const eligible = account.ccOnboardingFlags?.e10 === true
  return computeTrialState(eligible, account.claudeCodeTrialEndsAt ?? null)
}

export async function startProTrial(): Promise<ProTrialState> {
  return withFeatureHealth('api_pro_trial_start', async () => {
    const mock = getMockProTrialState()
    if (mock) {
      const endsAt = new Date(
        Date.now() + PRO_TRIAL_FALLBACK_DAYS * 24 * 60 * 60 * 1000,
      ).toISOString()
      setMockProTrialState({ endsAt })
      return computeTrialState(true, endsAt)
    }

    const result = await firstPartyApi.post<{ ends_at: string }>(
      '/api/oauth/organizations/:orgUUID/claude_code/pro_trial',
      {},
      { auth: 'teleport-org' },
    )
    if (!result.ok) {
      throw new Error(
        result.reason === 'no-auth'
          ? result.detail
          : `Pro trial start unavailable: ${result.reason}`,
      )
    }
    logForDebugging('Pro trial started', { level: 'debug' })
    cacheTrialEndsAt(result.data.ends_at)
    return computeTrialState(true, result.data.ends_at)
  })
}

/** An expired trial whose extra usage is not known to be enabled. */
export function shouldAutoOpenProTrialExpired(): boolean {
  if (getProTrialState().status !== 'expired') return false
  return getGlobalConfig().cachedExtraUsageDisabledReason !== null
}

export function formatTrialBadge(state: ProTrialState): string | null {
  switch (state.status) {
    case 'active': {
      const days = state.daysRemaining ?? 0
      return `Trial: ${days} ${days === 1 ? 'day' : 'days'} left`
    }
    case 'expired':
      return 'Usage credits'
    case 'ineligible':
    case 'not_started':
      return null
  }
}

function computeTrialState(
  eligible: boolean,
  endsAt: string | null,
): ProTrialState {
  if (!eligible) return INELIGIBLE
  if (!endsAt) return { status: 'not_started', daysRemaining: null }
  const end = new Date(endsAt)
  if (Number.isNaN(end.getTime())) {
    logError(new Error(`Invalid claude_code_trial_ends_at: ${endsAt}`))
    return INELIGIBLE
  }
  const remainingMs = end.getTime() - Date.now()
  if (remainingMs <= 0) return { status: 'expired', daysRemaining: 0 }
  return {
    status: 'active',
    daysRemaining: Math.ceil(remainingMs / (24 * 60 * 60 * 1000)),
  }
}

/** Records the trial end date on the cached account. */
function cacheTrialEndsAt(endsAt: string): void {
  saveGlobalConfig(current => {
    if (
      !current.oauthAccount ||
      current.oauthAccount.claudeCodeTrialEndsAt === endsAt
    ) {
      return current
    }
    return {
      ...current,
      oauthAccount: {
        ...current.oauthAccount,
        claudeCodeTrialEndsAt: endsAt,
      },
    }
  })
}
