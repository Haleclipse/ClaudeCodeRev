/** Lists the account's routine triggers. */

import axios from 'axios'
import { getOauthConfig } from '../../constants/oauth.js'
import { getOAuthHeaders, prepareApiRequest } from '../../utils/teleport/api.js'

export type RoutineTrigger = {
  id: string
  name: string
  // Set on one-shot routines
  run_once_at?: string
  last_fired_at?: string
}

function getTriggersHeaders(
  accessToken: string,
  orgUUID: string,
): Record<string, string> {
  return {
    ...getOAuthHeaders(accessToken),
    'anthropic-beta': 'ccr-triggers-2026-01-30',
    'x-organization-uuid': orgUUID,
  }
}

export async function fetchRoutineTriggers(): Promise<RoutineTrigger[]> {
  const { accessToken, orgUUID } = await prepareApiRequest()
  const headers = getTriggersHeaders(accessToken, orgUUID)
  const url = `${getOauthConfig().BASE_API_URL}/v1/code/triggers`
  const response = await axios.get<{ data?: RoutineTrigger[] }>(url, {
    headers,
  })
  return response.data.data ?? []
}
