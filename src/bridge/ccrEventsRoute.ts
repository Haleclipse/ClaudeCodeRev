// The request of a permission response event: the sessions events endpoint, or
// the CCR v2 code sessions endpoint with each event wrapped as a payload.

import { randomUUID } from 'crypto'
import { toInfraSessionId } from './sessionIdCompat.js'
import type { PermissionResponseEvent } from './types.js'

export function buildPermissionEventsRequest(
  baseUrl: string,
  sessionId: string,
  events: Array<PermissionResponseEvent & { uuid?: unknown }>,
  useCcrV2: boolean,
): { url: string; body: unknown } {
  if (!useCcrV2) {
    return {
      url: `${baseUrl}/v1/sessions/${sessionId}/events`,
      body: { events },
    }
  }
  const infraSessionId = toInfraSessionId(sessionId)
  return {
    url: `${baseUrl}/v1/code/sessions/${encodeURIComponent(infraSessionId)}/events`,
    body: {
      events: events.map(event => ({
        payload:
          typeof event.uuid === 'string' && event.uuid
            ? event
            : { ...event, uuid: randomUUID() },
      })),
    },
  }
}
