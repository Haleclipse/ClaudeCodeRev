/**
 * Session activity tracking with refcount-based heartbeat timer.
 *
 * The transport registers its keep-alive sender via registerSessionActivityCallback().
 * Callers (API streaming, tool execution) bracket their work with
 * startSessionActivity() / stopSessionActivity(). When the refcount is >0 a
 * periodic timer fires the registered callback every 30 seconds to keep the
 * container alive.
 *
 * Sending keep-alives is gated behind CLAUDE_CODE_REMOTE_SEND_KEEPALIVES.
 * Diagnostic logging always fires to help diagnose idle gaps.
 *
 * The state lives in one object per owner key.
 */

import { registerCleanup } from './cleanupRegistry.js'
import { logForDiagnosticsNoPII } from './diagLogs.js'
import { isEnvTruthy } from './envUtils.js'

const SESSION_ACTIVITY_INTERVAL_MS = 30_000

export type SessionActivityReason = 'api_call' | 'tool_exec'

const CLI_OWNER_KEY = 'cli'

// The key of the state the functions below work on
const getOwnerKey = (): string => CLI_OWNER_KEY

type SessionActivityState = {
  activityCallback: (() => void) | null
  refcount: number
  activeReasons: Map<SessionActivityReason, number>
  oldestActivityStartedAt: number | null
  heartbeatTimer: ReturnType<typeof setInterval> | null
  idleTimer: ReturnType<typeof setTimeout> | null
  // Set once the shutdown diagnostic is registered
  cleanupHandle: (() => void) | null
}

const sessionActivityStates = new Map<string, SessionActivityState>()

function createSessionActivityState(): SessionActivityState {
  return {
    activityCallback: null,
    refcount: 0,
    activeReasons: new Map(),
    oldestActivityStartedAt: null,
    heartbeatTimer: null,
    idleTimer: null,
    cleanupHandle: null,
  }
}

function getSessionActivityState(): SessionActivityState {
  const ownerKey = getOwnerKey()
  let state = sessionActivityStates.get(ownerKey)
  if (!state) {
    state = createSessionActivityState()
    sessionActivityStates.set(ownerKey, state)
  }
  return state
}

// The existing state, without creating one
function peekSessionActivityState(): SessionActivityState | null {
  return sessionActivityStates.get(getOwnerKey()) ?? null
}

function startHeartbeatTimer(state: SessionActivityState): void {
  clearIdleTimer(state)
  state.heartbeatTimer = setInterval(
    state => {
      logForDiagnosticsNoPII('debug', 'session_keepalive_heartbeat', {
        refcount: state.refcount,
      })
      if (isEnvTruthy(process.env.CLAUDE_CODE_REMOTE_SEND_KEEPALIVES)) {
        state.activityCallback?.()
      }
    },
    SESSION_ACTIVITY_INTERVAL_MS,
    state,
  )
}

function startIdleTimer(state: SessionActivityState): void {
  clearIdleTimer(state)
  if (state.activityCallback === null) {
    return
  }
  state.idleTimer = setTimeout(
    state => {
      logForDiagnosticsNoPII('info', 'session_idle_30s')
      state.idleTimer = null
    },
    SESSION_ACTIVITY_INTERVAL_MS,
    state,
  )
}

function clearIdleTimer(state: SessionActivityState): void {
  if (state.idleTimer !== null) {
    clearTimeout(state.idleTimer)
    state.idleTimer = null
  }
}

export function registerSessionActivityCallback(cb: () => void): void {
  const state = getSessionActivityState()
  state.activityCallback = cb
  // Restart timer if work is already in progress (e.g. reconnect during streaming)
  if (state.refcount > 0 && state.heartbeatTimer === null) {
    startHeartbeatTimer(state)
  }
}

export function unregisterSessionActivityCallback(): void {
  const state = peekSessionActivityState()
  if (!state) return
  state.activityCallback = null
  // Stop timer if the callback is removed
  if (state.heartbeatTimer !== null) {
    clearInterval(state.heartbeatTimer)
    state.heartbeatTimer = null
  }
  clearIdleTimer(state)
}

export function sendSessionActivitySignal(): void {
  const state = peekSessionActivityState()
  if (
    state &&
    isEnvTruthy(process.env.CLAUDE_CODE_REMOTE_SEND_KEEPALIVES)
  ) {
    state.activityCallback?.()
  }
}

export function isSessionActivityTrackingActive(): boolean {
  return (peekSessionActivityState()?.activityCallback ?? null) !== null
}

/**
 * Increment the activity refcount. When it transitions from 0→1 and a callback
 * is registered, start a periodic heartbeat timer.
 */
export function startSessionActivity(reason: SessionActivityReason): void {
  const state = getSessionActivityState()
  state.refcount++
  state.activeReasons.set(
    reason,
    (state.activeReasons.get(reason) ?? 0) + 1,
  )
  if (state.refcount === 1) {
    state.oldestActivityStartedAt = Date.now()
    if (state.activityCallback !== null && state.heartbeatTimer === null) {
      startHeartbeatTimer(state)
    }
  }
  if (state.cleanupHandle === null) {
    const ownerKey = getOwnerKey()
    state.cleanupHandle = registerCleanup(async () => {
      logForDiagnosticsNoPII('info', 'session_activity_at_shutdown', {
        owner_key: ownerKey,
        refcount: state.refcount,
        active: Object.fromEntries(state.activeReasons),
        // Only meaningful while work is in-flight; stale otherwise.
        oldest_activity_ms:
          state.refcount > 0 && state.oldestActivityStartedAt !== null
            ? Date.now() - state.oldestActivityStartedAt
            : null,
      })
    })
  }
}

/**
 * Decrement the activity refcount. When it reaches 0, stop the heartbeat timer
 * and start an idle timer that logs after 30s of inactivity.
 */
export function stopSessionActivity(reason: SessionActivityReason): void {
  const state = peekSessionActivityState()
  if (!state) return
  if (state.refcount > 0) {
    state.refcount--
  }
  const n = (state.activeReasons.get(reason) ?? 0) - 1
  if (n > 0) state.activeReasons.set(reason, n)
  else state.activeReasons.delete(reason)
  if (state.refcount === 0 && state.heartbeatTimer !== null) {
    clearInterval(state.heartbeatTimer)
    state.heartbeatTimer = null
    startIdleTimer(state)
  }
}
