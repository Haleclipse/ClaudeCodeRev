import { withFeatureHealth } from '../analytics/featureHealth.js'
import { firstPartyApi } from '../http/firstParty.js'

export type AdminRequestType = 'limit_increase' | 'seat_upgrade'

export type AdminRequestStatus = 'pending' | 'approved' | 'dismissed'

export type AdminRequestSeatUpgradeDetails = {
  message?: string | null
  current_seat_tier?: string | null
}

export type AdminRequestCreateParams =
  | {
      request_type: 'limit_increase'
      details: null
    }
  | {
      request_type: 'seat_upgrade'
      details: AdminRequestSeatUpgradeDetails
    }

export type AdminRequest = {
  uuid: string
  status: AdminRequestStatus
  requester_uuid?: string | null
  created_at: string
} & (
  | {
      request_type: 'limit_increase'
      details: null
    }
  | {
      request_type: 'seat_upgrade'
      details: AdminRequestSeatUpgradeDetails
    }
)

/**
 * Create an admin request (limit increase or seat upgrade).
 *
 * For Team/Enterprise users who don't have billing/admin permissions,
 * this creates a request that their admin can act on.
 *
 * If a pending request of the same type already exists for this user,
 * returns the existing request instead of creating a new one.
 */
export async function createAdminRequest(
  params: AdminRequestCreateParams,
): Promise<AdminRequest> {
  return withFeatureHealth('api_admin_request_create', async () => {
    const res = await firstPartyApi.post<AdminRequest>(
      '/api/oauth/organizations/:orgUUID/admin_requests',
      params,
      { auth: 'teleport-org' },
    )
    if (!res.ok) {
      throw new Error(
        res.reason === 'no-auth'
          ? res.detail
          : `admin_requests: ${res.reason}`,
      )
    }

    return res.data
  })
}

/**
 * Get pending admin request of a specific type for the current user.
 *
 * Returns the pending request if one exists, otherwise null.
 */
export async function getMyAdminRequests(
  requestType: AdminRequestType,
  statuses: AdminRequestStatus[],
): Promise<AdminRequest[] | null> {
  return withFeatureHealth('api_admin_request_list', async () => {
    const query = new URLSearchParams({ request_type: requestType })
    for (const status of statuses) {
      query.append('statuses', status)
    }

    const res = await firstPartyApi.get<AdminRequest[] | null>(
      `/api/oauth/organizations/:orgUUID/admin_requests/me?${query}`,
      { auth: 'teleport-org' },
    )
    if (!res.ok) {
      throw new Error(
        res.reason === 'no-auth'
          ? res.detail
          : `admin_requests/me: ${res.reason}`,
      )
    }

    return res.data
  })
}

type AdminRequestEligibilityResponse = {
  request_type: AdminRequestType
  is_allowed: boolean
}

/**
 * Check if a specific admin request type is allowed for this org.
 */
export async function checkAdminRequestEligibility(
  requestType: AdminRequestType,
): Promise<AdminRequestEligibilityResponse | null> {
  return withFeatureHealth('api_admin_request_eligibility', async () => {
    const res = await firstPartyApi.get<AdminRequestEligibilityResponse>(
      `/api/oauth/organizations/:orgUUID/admin_requests/eligibility?request_type=${requestType}`,
      { auth: 'teleport-org' },
    )
    if (!res.ok) {
      throw new Error(
        res.reason === 'no-auth'
          ? res.detail
          : `admin_requests/eligibility: ${res.reason}`,
      )
    }

    return res.data
  })
}
