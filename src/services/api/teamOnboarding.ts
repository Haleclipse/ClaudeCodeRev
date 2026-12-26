/**
 * Team onboarding guides shared through the organization: the guide API and
 * the switch for sharing.
 */
import axios from 'axios'
import { getOauthConfig, OAUTH_BETA_HEADER } from '../../constants/oauth.js'
import { getClaudeAIOAuthTokens } from '../../utils/auth.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { getOAuthHeaders, prepareApiRequest } from '../../utils/teleport/api.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { logEvent } from '../analytics/index.js'

export type OnboardingGuide = {
  short_code: string
  share_url: string
  updated_at: string
}

const REQUEST_TIMEOUT_MS = 10_000

export function isOnboardingShareEnabled(): boolean {
  if (isEssentialTrafficOnly()) return false
  if (!getClaudeAIOAuthTokens()?.accessToken) return false
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_flint_harbor_share', false)
}

async function prepareOnboardingRequest() {
  const { accessToken, orgUUID } = await prepareApiRequest()
  return {
    orgUUID,
    headers: {
      ...getOAuthHeaders(accessToken),
      'anthropic-beta': OAUTH_BETA_HEADER,
    },
  }
}

export async function createOnboardingGuide(
  content: string,
  name?: string,
): Promise<OnboardingGuide> {
  const { orgUUID, headers } = await prepareOnboardingRequest()
  const url = `${getOauthConfig().BASE_API_URL}/api/organizations/${orgUUID}/claude_code/onboarding`
  const response = await axios.post<OnboardingGuide>(
    url,
    { content, name },
    { headers, timeout: REQUEST_TIMEOUT_MS },
  )
  logEvent('tengu_team_onboarding_share_created', {})
  return response.data
}

export async function updateOnboardingGuide(
  shortCode: string,
  content: string,
): Promise<OnboardingGuide> {
  const { orgUUID, headers } = await prepareOnboardingRequest()
  const url = `${getOauthConfig().BASE_API_URL}/api/organizations/${orgUUID}/claude_code/onboarding/${encodeURIComponent(shortCode)}`
  const response = await axios.put<OnboardingGuide>(
    url,
    { content },
    { headers, timeout: REQUEST_TIMEOUT_MS },
  )
  logEvent('tengu_team_onboarding_share_updated', {})
  return response.data
}

export async function deleteOnboardingGuide(shortCode: string): Promise<void> {
  const { orgUUID, headers } = await prepareOnboardingRequest()
  const url = `${getOauthConfig().BASE_API_URL}/api/organizations/${orgUUID}/claude_code/onboarding/${encodeURIComponent(shortCode)}`
  await axios.delete(url, { headers, timeout: REQUEST_TIMEOUT_MS })
  logEvent('tengu_team_onboarding_share_deleted', {})
}

export async function listOnboardingGuides(): Promise<OnboardingGuide[]> {
  const { orgUUID, headers } = await prepareOnboardingRequest()
  const url = `${getOauthConfig().BASE_API_URL}/api/organizations/${orgUUID}/claude_code/onboarding`
  const response = await axios.get<{ guides: OnboardingGuide[] }>(url, {
    headers,
    timeout: REQUEST_TIMEOUT_MS,
  })
  return response.data.guides
}
