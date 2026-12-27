import { useEffect, useState } from 'react'
import { useClock } from '../../ink.js'

const HINT_DISPLAY_DURATION_MS = 5000

let hasShownThisSession = false

/**
 * Hook to manage the /fast hint display next to the fast icon.
 * Shows the hint for 5 seconds once per session.
 */
export function useShowFastIconHint(showFastIcon: boolean): boolean {
  const [showHint, setShowHint] = useState(false)
  const clock = useClock()

  useEffect(() => {
    if (hasShownThisSession || !showFastIcon) {
      return
    }

    hasShownThisSession = true
    setShowHint(true)

    const cancel = clock.setTimeout(
      () => setShowHint(false),
      HINT_DISPLAY_DURATION_MS,
    )

    return () => {
      cancel()
      setShowHint(false)
    }
  }, [showFastIcon, clock])

  return showHint
}
