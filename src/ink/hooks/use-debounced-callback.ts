import { useCallback, useContext, useEffect, useRef } from 'react'
import {
  ClockContext,
  setCancellableTimeout,
} from '../components/ClockContext.js'

/**
 * Debounced version of `callback`, timed through the shared clock when there
 * is one. Each call cancels the pending one; unmounting cancels it too.
 */
export function useDebouncedCallback<A extends unknown[]>(
  callback: (...args: A) => void,
  delayMs: number,
): (...args: A) => void {
  const clock = useContext(ClockContext)
  const callbackRef = useRef(callback)
  callbackRef.current = callback
  const cancelRef = useRef<(() => void) | null>(null)

  useEffect(() => () => cancelRef.current?.(), [])

  const schedule = clock?.setTimeout ?? setCancellableTimeout
  return useCallback(
    (...args: A) => {
      cancelRef.current?.()
      cancelRef.current = schedule(() => {
        cancelRef.current = null
        callbackRef.current(...args)
      }, delayMs)
    },
    [schedule, delayMs],
  )
}
