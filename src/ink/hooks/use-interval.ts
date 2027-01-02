import { useContext, useMemo, useRef, useSyncExternalStore } from 'react'
import {
  ClockContext,
  getNullSnapshot,
  subscribeNothing,
} from '../components/ClockContext.js'
import { FRAME_INTERVAL_MS } from '../constants.js'

/**
 * Returns the clock time, updating at the given interval: the time advances in
 * whole frames of the interval, rounded up to frames (0 without a clock).
 * Subscribes as non-keepAlive — won't keep the clock alive on its own,
 * but updates whenever a keepAlive subscriber (e.g. the spinner)
 * is driving the clock.
 *
 * Use this to drive pure time-based computations (shimmer position,
 * frame index) from the shared clock.
 */
export function useAnimationTimer(intervalMs: number): number {
  const clock = useContext(ClockContext)
  const step = Math.ceil(intervalMs / FRAME_INTERVAL_MS) * FRAME_INTERVAL_MS

  return useSyncExternalStore(
    clock ? clock.subscribeFollower : subscribeNothing,
    () => (clock ? Math.floor(clock.now() / step) * step : 0),
  )
}

/**
 * Interval hook backed by the shared Clock.
 *
 * Each tick is scheduled through the clock's `setTimeout`, re-arming after the
 * callback returns (or throws).
 * Pass `null` for intervalMs to pause.
 */
export function useInterval(
  callback: () => void,
  intervalMs: number | null,
): void {
  const callbackRef = useRef(callback)
  callbackRef.current = callback

  const clock = useContext(ClockContext)

  // The timers run while the store is subscribed
  const subscribe = useMemo(
    () =>
      !clock || intervalMs === null
        ? subscribeNothing
        : (_onStoreChange: () => void) => {
            let cancelled = false
            let cancel: () => void
            const tick = (): void => {
              if (cancelled) return
              try {
                callbackRef.current()
              } finally {
                if (!cancelled) cancel = clock.setTimeout(tick, intervalMs)
              }
            }
            cancel = clock.setTimeout(tick, intervalMs)
            return () => {
              cancelled = true
              cancel()
            }
          },
    [clock, intervalMs],
  )
  useSyncExternalStore(subscribe, getNullSnapshot)
}
