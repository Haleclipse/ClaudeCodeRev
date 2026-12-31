/**
 * Team onboarding guides shared through the organization: the guide API and
 * the switch for sharing.
 */
import { OAUTH_BETA_HEADER } from '../../constants/oauth.js'
import { getClaudeAIOAuthTokens } from '../../utils/auth.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { logEvent } from '../analytics/index.js'
import { firstPartyApi, type FirstPartyResult } from '../http/firstParty.js'

export type OnboardingGuide = {
  short_code: string
  share_url: string
  updated_at: string
}

const REQUEST_TIMEOUT_MS = 10_000

const REQUEST_OPTIONS = {
  auth: 'teleport-org' as const,
  timeout: REQUEST_TIMEOUT_MS,
  headers: {
    'anthropic-beta': OAUTH_BETA_HEADER,
  },
}

export function isOnboardingShareEnabled(): boolean {
  if (isEssentialTrafficOnly()) return false
  if (!getClaudeAIOAuthTokens()?.accessToken) return false
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_flint_harbor_share', false)
}

function unwrapResult<T>(result: FirstPartyResult<T>): T {
  if (!result.ok) {
    throw new Error(
      result.reason === 'no-auth'
        ? result.detail
        : `Onboarding guide unavailable: ${result.reason}`,
    )
  }
  return result.data
}

export async function createOnboardingGuide(
  content: string,
  name?: string,
): Promise<OnboardingGuide> {
  const result = await firstPartyApi.post<OnboardingGuide>(
    '/api/organizations/:orgUUID/claude_code/onboarding',
    { content, name },
    REQUEST_OPTIONS,
  )
  const guide = unwrapResult(result)
  logEvent('tengu_team_onboarding_share_created', {})
  return guide
}

export async function updateOnboardingGuide(
  shortCode: string,
  content: string,
): Promise<OnboardingGuide> {
  const result = await firstPartyApi.put<OnboardingGuide>(
    `/api/organizations/:orgUUID/claude_code/onboarding/${encodeURIComponent(shortCode)}`,
    { content },
    REQUEST_OPTIONS,
  )
  const guide = unwrapResult(result)
  logEvent('tengu_team_onboarding_share_updated', {})
  return guide
}

export async function deleteOnboardingGuide(shortCode: string): Promise<void> {
  const result = await firstPartyApi.delete(
    `/api/organizations/:orgUUID/claude_code/onboarding/${encodeURIComponent(shortCode)}`,
    REQUEST_OPTIONS,
  )
  unwrapResult(result)
  logEvent('tengu_team_onboarding_share_deleted', {})
}

export async function listOnboardingGuides(): Promise<OnboardingGuide[]> {
  const result = await firstPartyApi.get<{ guides: OnboardingGuide[] }>(
    '/api/organizations/:orgUUID/claude_code/onboarding',
    REQUEST_OPTIONS,
  )
  return unwrapResult(result).guides
}
