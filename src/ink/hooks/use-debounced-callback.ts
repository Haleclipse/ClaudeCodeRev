import {
  useCallback,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react'
import {
  ClockContext,
  getNullSnapshot,
  setCancellableTimeout,
} from '../components/ClockContext.js'

/**
 * Debounced version of `callback`, timed through the shared clock when there
 * is one. Each call cancels the pending one; unmounting cancels it too, and so
 * does `cancel()`.
 */
export function useDebouncedCallback<A extends unknown[]>(
  callback: (...args: A) => void,
  delayMs: number,
): ((...args: A) => void) & { cancel: () => void } {
  const clock = useContext(ClockContext)
  const callbackRef = useRef(callback)
  callbackRef.current = callback
  const cancelRef = useRef<(() => void) | null>(null)

  // Unsubscribing, on unmount, cancels the pending call
  const subscribe = useCallback(
    (_onStoreChange: () => void) => () => cancelRef.current?.(),
    [],
  )
  useSyncExternalStore(subscribe, getNullSnapshot)

  const schedule = clock?.setTimeout ?? setCancellableTimeout
  return useMemo(() => {
    const debounced = (...args: A) => {
      cancelRef.current?.()
      cancelRef.current = schedule(() => {
        cancelRef.current = null
        callbackRef.current(...args)
      }, delayMs)
    }
    debounced.cancel = () => {
      cancelRef.current?.()
      cancelRef.current = null
    }
    return debounced
  }, [schedule, delayMs])
}
