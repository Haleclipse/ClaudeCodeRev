import { useEffect, useRef, useState } from 'react'
import { getLastInteractionTime } from '../bootstrap/state.js'
import { useTerminalFocus } from '../ink/hooks/use-terminal-focus.js'
import { useClock } from '../ink.js'
import { logFeatureSad } from '../services/analytics/featureHealth.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../services/analytics/index.js'
import {
  fetchBranchPrStatus,
  isPrStatusRestEnabled,
  type PrStatus,
  prStatusChanged,
} from '../utils/ghPrStatus.js'

const POLL_INTERVAL_MS = 60_000
const SLOW_GH_THRESHOLD_MS = 4_000
const IDLE_STOP_MS = 60 * 60_000 // stop polling after 60 min idle
/** Least time since the last fetch for regained focus to fetch again. */
const FOCUS_REFRESH_MIN_MS = 10_000

export type PrStatusState = {
  pr: PrStatus | null
  /** The REST API has no token for the remote's host. */
  needsAuth: boolean
  lastUpdated: number
}

const INITIAL_STATE: PrStatusState = {
  pr: null,
  needsAuth: false,
  lastUpdated: 0,
}

/** Least interval while the terminal is unfocused. */
const BLURRED_MIN_INTERVAL_MS = 300_000

/**
 * Polls PR review status while the session is active: every 60s with
 * `gh pr view`; with the REST API, less often the longer the user is idle, the
 * longer no PR has been found, and while unfocused, and again at once when
 * focus returns. With either, polls again at once when `prStatusChanged` fires.
 * When no interaction is detected for
 * 60 minutes, the loop stops — no timers remain. React re-runs the effect when
 * isLoading changes (turn starts/ends), restarting the loop. Effect setup
 * schedules the next poll relative to the last fetch time so turn boundaries
 * don't fetch more than once per interval. Disables permanently
 * if a fetch exceeds 4s.
 *
 * Pass `enabled: false` to skip polling entirely (hook still must be
 * called unconditionally to satisfy the rules of hooks).
 */
export function usePrStatus(isLoading: boolean, enabled = true): PrStatusState {
  const [prStatus, setPrStatus] = useState<PrStatusState>(INITIAL_STATE)
  // Bumped to restart the loop when focus returns or `prStatusChanged` fires
  const [refreshNonce, setRefreshNonce] = useState(0)
  const timeoutRef = useRef<(() => void) | null>(null)
  const disabledRef = useRef(false)
  const lastFetchRef = useRef(0)
  // Fetches in a row that found no PR; 1 while a login is needed
  const emptyStreakRef = useRef(0)
  const clock = useClock()
  const isFocused = useTerminalFocus()
  const focusedRef = useRef(isFocused)
  focusedRef.current = isFocused

  useEffect(() => {
    if (!isPrStatusRestEnabled()) return
    if (!isFocused || disabledRef.current) return
    if (lastFetchRef.current === 0) return
    if (Date.now() - lastFetchRef.current < FOCUS_REFRESH_MIN_MS) return
    emptyStreakRef.current = 0
    lastFetchRef.current = 0
    setRefreshNonce(n => n + 1)
  }, [isFocused])

  useEffect(() => {
    return prStatusChanged.subscribe(() => {
      if (disabledRef.current) return
      emptyStreakRef.current = 0
      lastFetchRef.current = 0
      setRefreshNonce(n => n + 1)
    })
  }, [])

  useEffect(() => {
    if (!enabled) return
    if (disabledRef.current) return

    let cancelled = false
    let lastSeenInteractionTime = -1
    let lastActivityTimestamp = Date.now()

    // The fixed interval, unless the REST API is polled; restarting the loop
    // does not count the empty fetches
    function nextDelay(restarting: boolean): number {
      if (!isPrStatusRestEnabled()) return POLL_INTERVAL_MS
      return restPollDelay(
        focusedRef.current,
        Date.now() - getLastInteractionTime(),
        restarting ? 0 : emptyStreakRef.current,
      )
    }

    async function poll() {
      if (cancelled) return

      const currentInteractionTime = getLastInteractionTime()
      if (lastSeenInteractionTime !== currentInteractionTime) {
        lastSeenInteractionTime = currentInteractionTime
        lastActivityTimestamp = Date.now()
      } else if (Date.now() - lastActivityTimestamp >= IDLE_STOP_MS) {
        return
      }

      const start = Date.now()
      const result = await fetchBranchPrStatus()
      if (cancelled) return
      lastFetchRef.current = start
      const needsAuth = result === 'needs-auth',
        pr = needsAuth ? null : result
      // Waiting for a login does not lengthen the backoff
      emptyStreakRef.current = needsAuth
        ? 1
        : pr === null
          ? emptyStreakRef.current + 1
          : 0

      setPrStatus(prev => {
        if (
          prev.lastUpdated > 0 &&
          prev.pr?.number === pr?.number &&
          prev.pr?.reviewState === pr?.reviewState &&
          prev.needsAuth === needsAuth
        ) {
          return prev
        }
        return { pr, needsAuth, lastUpdated: Date.now() }
      })

      const elapsedMs = Date.now() - start
      if (elapsedMs > SLOW_GH_THRESHOLD_MS) {
        disabledRef.current = true
        if (isPrStatusRestEnabled()) {
          logFeatureSad('github_pr_status_direct', 'slow_disabled', {
            elapsed_ms:
              elapsedMs as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
        }
        return
      }

      if (!cancelled) {
        timeoutRef.current = clock.setTimeout(poll, nextDelay(false))
      }
    }

    const delay = nextDelay(true),
      elapsed = Date.now() - lastFetchRef.current
    if (elapsed >= delay) {
      void poll()
    } else {
      timeoutRef.current = clock.setTimeout(poll, delay - elapsed)
    }

    return () => {
      cancelled = true
      if (timeoutRef.current) {
        timeoutRef.current()
        timeoutRef.current = null
      }
    }
  }, [isLoading, enabled, refreshNonce, clock])

  return prStatus
}

/**
 * The REST polling interval: the largest of one by idle time (90s to 30min),
 * one by empty fetches in a row (90s to 30min) and, unfocused, 5min.
 */
function restPollDelay(
  focused: boolean,
  idleMs: number,
  emptyStreak: number,
): number {
  const byIdle =
      idleMs < 30_000
        ? 90_000
        : idleMs < 300_000
          ? 180_000
          : idleMs < 1_800_000
            ? 600_000
            : 1_800_000,
    byStreak =
      emptyStreak <= 0
        ? 90_000
        : emptyStreak === 1
          ? 300_000
          : emptyStreak === 2
            ? 900_000
            : 1_800_000
  return Math.max(byIdle, byStreak, focused ? 0 : BLURRED_MIN_INTERVAL_MS)
}
