// Creates a function that calls one function on the first call and another
// function on the second call within a certain timeout

import { useCallback, useEffect, useRef } from 'react'
import { useClock } from '../ink.js'

export const DOUBLE_PRESS_TIMEOUT_MS = 800

export function useDoublePress(
  setPending: (pending: boolean) => void,
  onDoublePress: () => void,
  onFirstPress?: () => void,
  timeoutMs: number = DOUBLE_PRESS_TIMEOUT_MS,
): () => void {
  const clock = useClock()
  const lastPressRef = useRef<number>(0)
  const timeoutRef = useRef<(() => void) | undefined>(undefined)

  const clearTimeoutSafe = useCallback(() => {
    if (timeoutRef.current) {
      timeoutRef.current()
      timeoutRef.current = undefined
    }
  }, [])

  // Cleanup timeout on unmount
  useEffect(() => {
    return () => {
      clearTimeoutSafe()
    }
  }, [clearTimeoutSafe])

  return useCallback(() => {
    const now = Date.now()
    const timeSinceLastPress = now - lastPressRef.current
    const isDoublePress =
      timeSinceLastPress <= timeoutMs && timeoutRef.current !== undefined

    if (isDoublePress) {
      // Double press detected
      clearTimeoutSafe()
      setPending(false)
      onDoublePress()
    } else {
      // First press
      onFirstPress?.()
      setPending(true)

      // Clear any existing timeout and set new one
      clearTimeoutSafe()
      timeoutRef.current = clock.setTimeout(() => {
        setPending(false)
        timeoutRef.current = undefined
      }, timeoutMs)
    }

    lastPressRef.current = now
  }, [
    setPending,
    onDoublePress,
    onFirstPress,
    clearTimeoutSafe,
    clock,
    timeoutMs,
  ])
}
