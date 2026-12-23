/**
 * Subscribe / unsubscribe a remote session to a GitHub PR's autofix events
 * (CI failures and review comments delivered to the session).
 */

import axios from 'axios'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import { extractErrorDetail } from './debugUtils.js'
import { toCompatSessionId } from './sessionIdCompat.js'

const ANTHROPIC_VERSION = '2023-06-01'
const CCR_BYOC_BETA = 'ccr-byoc-2025-07-29'

/**
 * POST /v1/code/github/{subscribe|unsubscribe}-pr. A 409 (already in that
 * state) counts as success. Returns false on any failure.
 */
export async function setPrSubscription(
  action: 'subscribe' | 'unsubscribe',
  sessionId: string,
  repo: string,
  prNumber: number,
  baseUrl: string,
  getAccessToken: () => string | undefined,
): Promise<boolean> {
  const accessToken = getAccessToken()
  if (!accessToken) {
    logForDebugging(`[bridge] No access token for ${action}-pr`)
    return false
  }
  const url = `${baseUrl}/v1/code/github/${action}-pr`
  const body = {
    session_id: toCompatSessionId(sessionId),
    repo,
    pr_number: prNumber,
  }
  let response
  try {
    response = await axios.post(url, body, {
      headers: prSubscriptionHeaders(accessToken),
      timeout: 10_000,
      validateStatus: s => s < 500,
    })
  } catch (err: unknown) {
    logForDebugging(`[bridge] ${action}-pr request failed: ${errorMessage(err)}`)
    return false
  }
  if (
    !(
      (response.status >= 200 && response.status < 300) ||
      response.status === 409
    )
  ) {
    const detail = extractErrorDetail(response.data)
    logForDebugging(
      `[bridge] ${action}-pr failed ${response.status}${detail ? `: ${detail}` : ''}`,
    )
    return false
  }
  logForDebugging(`[bridge] ${action}-pr ${repo}#${prNumber} ok`)
  return true
}

/**
 * POST /v1/code/slack/{subscribe|unsubscribe}-thread. A 409 counts as success.
 * Returns false on any failure.
 */
export async function setSlackThreadSubscription(
  action: 'subscribe' | 'unsubscribe',
  sessionId: string,
  channel: string,
  threadTs: string,
  baseUrl: string,
  getAccessToken: () => string | undefined,
): Promise<boolean> {
  const accessToken = getAccessToken()
  if (!accessToken) {
    logForDebugging(`[bridge] No access token for ${action}-thread`)
    return false
  }
  const url = `${baseUrl}/v1/code/slack/${action}-thread`
  const body = {
    session_id: toCompatSessionId(sessionId),
    channel,
    thread_ts: threadTs,
  }
  let response
  try {
    response = await axios.post(url, body, {
      headers: prSubscriptionHeaders(accessToken),
      timeout: 10_000,
      validateStatus: s => s < 500,
    })
  } catch (err: unknown) {
    logForDebugging(
      `[bridge] ${action}-thread request failed: ${errorMessage(err)}`,
    )
    return false
  }
  if (
    !(
      (response.status >= 200 && response.status < 300) ||
      response.status === 409
    )
  ) {
    const detail = extractErrorDetail(response.data)
    logForDebugging(
      `[bridge] ${action}-thread failed ${response.status}${detail ? `: ${detail}` : ''}`,
    )
    return false
  }
  logForDebugging(`[bridge] ${action}-thread ${channel}/${threadTs} ok`)
  return true
}

function prSubscriptionHeaders(
  accessToken: string,
  orgUUID?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
    'anthropic-beta': CCR_BYOC_BETA,
  }
  if (orgUUID !== undefined) {
    headers['x-organization-uuid'] = orgUUID
  }
  return headers
}
