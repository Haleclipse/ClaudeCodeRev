import { useContext, useMemo, useRef, useSyncExternalStore } from 'react'
import {
  ClockContext,
  setCancellableTimeout,
  subscribeNothing,
} from '../components/ClockContext.js'

// The snapshot of the callback form, which reads no value
const getFalseSnapshot = () => false

/**
 * Timeout timed through the shared clock when there is one. A `null` delay
 * disables it.
 *
 * `useTimeout(callback, ms, deps)` calls `callback` once `ms` has passed.
 * `useTimeout(ms, resetKey)` returns whether `ms` has passed, starting over
 * when `resetKey` changes.
 */
export function useTimeout(
  callback: () => void,
  ms: number | null,
  deps?: readonly unknown[],
): undefined
export function useTimeout(ms: number | null, resetKey?: unknown): boolean
export function useTimeout(
  first: (() => void) | number | null,
  second?: unknown,
  deps?: readonly unknown[],
): boolean | undefined {
  const clock = useContext(ClockContext)
  const isCallback = typeof first === 'function'
  const callback = isCallback ? first : null
  const ms = (isCallback ? second : first) as number | null
  const resetKey = isCallback ? undefined : second
  const callbackRef = useRef(callback)
  callbackRef.current = callback
  const elapsedRef = useRef(false)
  const schedule = clock?.setTimeout ?? setCancellableTimeout

  // Subscribing starts the timer; unsubscribing cancels it
  const subscribe = useMemo(
    () =>
      ms === null
        ? subscribeNothing
        : (onStoreChange: () => void) => {
            elapsedRef.current = false
            onStoreChange()
            return schedule(() => {
              elapsedRef.current = true
              if (isCallback) callbackRef.current?.()
              else onStoreChange()
            }, ms)
          },
    [schedule, ms, isCallback, resetKey, ...(deps ?? [])],
  )
  const isElapsed = useSyncExternalStore(
    subscribe,
    isCallback ? getFalseSnapshot : () => elapsedRef.current,
  )

  if (!isCallback) return isElapsed
}
