import { useContext } from 'react'
import { type Clock, ClockContext } from '../components/ClockContext.js'

/** The shared animation clock. Throws outside a `ClockProvider`. */
export function useClock(): Clock {
  const clock = useContext(ClockContext)
  if (!clock) throw Error('useClock must be used within a ClockProvider')
  return clock
}
