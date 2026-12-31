import axios from 'axios'
// Import order mirrors the module-init order of the 2.1.92 bundle.
import { randomUUID } from '../utils/crypto.js'
import {
  getTerminalFocus,
  onInteraction,
  onTerminalFocusChange,
} from '../bootstrap/state.js'
import { logForDebugging } from '../utils/debug.js'
import { getClientPlatform } from '../utils/http.js'
import { isEssentialTrafficOnly } from '../utils/privacyLevel.js'

/**
 * Remote Control client presence: while a bridge session is up, each user
 * interaction (throttled to one per PRESENCE_PULSE_MS) tells the server this
 * terminal is actively in use, so claude.ai can show the session as attended.
 * Fire-and-forget — failures are logged and ignored.
 * Terminal focus changes are logged too; regaining focus sends a pulse
 * right away (still throttled). No pulse is sent while the terminal is known
 * to be blurred.
 */

type PresenceTarget = {
  sessionId: string
  baseUrl: string
  getAuthHeaders: () => Record<string, string>
}

/** The pulses of one bridge session; `teardown` stops them. */
export type PresencePulse = { teardown: () => void }

// Pulse throttle, and the request timeout
const PRESENCE_PULSE_MS = 5000
// Stable for the process: identifies this terminal across sessions
const CLIENT_ID = randomUUID()
// The handle handed out when nothing is sent
const NO_PRESENCE: PresencePulse = { teardown: () => {} }

// Send presence pulses for a bridge session until the handle is torn down.
export function sendPresencePulse(
  sessionId: string,
  baseUrl: string,
  getAuthHeaders: () => Record<string, string>,
): PresencePulse {
  if (isEssentialTrafficOnly()) return NO_PRESENCE
  const target: PresenceTarget = { sessionId, baseUrl, getAuthHeaders }
  let connectedAt: string | null = null
  let lastPulseAt = 0

  const pulse = (): void => {
    if (getTerminalFocus() === false) {
      logForDebugging('[presence] pulse skipped (terminal blurred)')
      return
    }
    const now = Date.now()
    if (now - lastPulseAt < PRESENCE_PULSE_MS) return
    lastPulseAt = now
    connectedAt ??= new Date(now).toISOString()
    const url = `${target.baseUrl}/v1/code/sessions/${target.sessionId}/client/presence`
    logForDebugging(`[presence] pulse → ${url}`)
    void axios
      .post(
        url,
        { client_id: CLIENT_ID, connected_at: connectedAt },
        {
          headers: {
            ...target.getAuthHeaders(),
            'anthropic-version': '2023-06-01',
            'anthropic-client-platform': getClientPlatform(),
          },
          timeout: PRESENCE_PULSE_MS,
          validateStatus: () => true,
        },
      )
      .then(
        response => {
          if (response.status >= 400) {
            logForDebugging(`[presence] pulse got ${response.status}`)
          }
        },
        () => {},
      )
  }
  let unsubscribe: (() => void) | null = onInteraction(pulse)
  let unsubscribeFocus: (() => void) | null = onTerminalFocusChange(() => {
    const focused = getTerminalFocus()
    logForDebugging(
      `[presence] terminal focus → ${focused === undefined ? 'unknown' : focused ? 'focused' : 'blurred'}`,
    )
    if (focused === true) pulse()
  })
  logForDebugging(`[presence] wired for session ${sessionId}`)
  return {
    teardown() {
      unsubscribe?.()
      unsubscribe = null
      unsubscribeFocus?.()
      unsubscribeFocus = null
      connectedAt = null
    },
  }
}
