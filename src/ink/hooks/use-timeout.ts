import { useContext, useEffect, useRef, useState } from 'react'
import {
  ClockContext,
  setCancellableTimeout,
} from '../components/ClockContext.js'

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
  const [isElapsed, setIsElapsed] = useState(false)
  const schedule = clock?.setTimeout ?? setCancellableTimeout

  useEffect(() => {
    if (ms === null) return
    if (isCallback) return schedule(() => callbackRef.current?.(), ms)
    setIsElapsed(false)
    return schedule(() => setIsElapsed(true), ms)
  }, [clock, ms, isCallback, resetKey, ...(deps ?? [])])

  if (!isCallback) return isElapsed
}
