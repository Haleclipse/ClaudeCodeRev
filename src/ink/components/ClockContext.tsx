import React, { createContext, useEffect, useState } from 'react'
import { FRAME_INTERVAL_MS } from '../constants.js'
import { useTerminalFocus } from '../hooks/use-terminal-focus.js'

export type Clock = {
  /** Subscribes and keeps the clock running. */
  subscribeKeepAlive: (onChange: () => void) => () => void
  /** Subscribes to ticks that other subscribers keep coming. */
  subscribeFollower: (onChange: () => void) => () => void
  now: () => number
  setTickInterval: (ms: number) => void
  /** setTimeout that returns its own cancel function. */
  setTimeout: (fn: () => void, ms: number) => () => void
}

export function createClock(tickIntervalMs: number): Clock {
  const subscribers = new Map<() => void, boolean>()
  let interval: ReturnType<typeof setInterval> | null = null
  let currentTickIntervalMs = tickIntervalMs
  const startTime = performance.now()
  // Snapshot of the current tick's time, ensuring all subscribers in the same
  // tick see the same value (keeps animations synchronized)
  let tickTime = 0

  function tick(): void {
    tickTime = performance.now() - startTime
    for (const onChange of subscribers.keys()) {
      onChange()
    }
  }

  function updateInterval(): void {
    const anyKeepAlive = [...subscribers.values()].some(Boolean)

    if (anyKeepAlive) {
      if (interval) {
        clearInterval(interval)
        interval = null
      }
      interval = setInterval(tick, currentTickIntervalMs)
    } else if (interval) {
      clearInterval(interval)
      interval = null
    }
  }

  function subscribe(onChange: () => void, keepAlive: boolean): () => void {
    subscribers.set(onChange, keepAlive)
    updateInterval()
    return () => {
      subscribers.delete(onChange)
      updateInterval()
    }
  }

  return {
    subscribeKeepAlive(onChange) {
      return subscribe(onChange, true)
    },

    subscribeFollower(onChange) {
      return subscribe(onChange, false)
    },

    now() {
      // When the clock interval is running, return the synchronized tickTime
      // so all subscribers in the same tick see the same value.
      // When paused (no keepAlive subscribers), return real-time to avoid
      // returning a stale tickTime from the last tick before the pause.
      if (interval && tickTime) {
        return tickTime
      }
      return performance.now() - startTime
    },

    setTickInterval(ms) {
      if (ms === currentTickIntervalMs) return
      currentTickIntervalMs = ms
      updateInterval()
    },

    setTimeout(fn, ms) {
      const timer = setTimeout(fn, ms)
      return () => clearTimeout(timer)
    },
  }
}

/** Same shape as `Clock.setTimeout`, for hooks rendered without a clock. */
export const setCancellableTimeout: Clock['setTimeout'] = (fn, ms) => {
  const timer = setTimeout(fn, ms)
  return () => clearTimeout(timer)
}

/** A subscribe function that never notifies, for hooks that are paused or have no clock. */
export const subscribeNothing = () => () => {}

/** A snapshot that never changes, for stores used only for their subscription. */
export const getNullSnapshot = () => null

export const ClockContext = createContext<Clock | null>(null)

const BLURRED_TICK_INTERVAL_MS = FRAME_INTERVAL_MS * 2

// Own component so App.tsx doesn't re-render when the clock is created.
// The clock value is stable (created once via useState), so the provider
// never causes consumer re-renders on its own.
export function ClockProvider({
  children,
}: {
  children: React.ReactNode
}): React.ReactNode {
  const [clock] = useState(() => createClock(FRAME_INTERVAL_MS))
  const focused = useTerminalFocus()

  useEffect(() => {
    clock.setTickInterval(
      focused ? FRAME_INTERVAL_MS : BLURRED_TICK_INTERVAL_MS,
    )
  }, [clock, focused])

  return <ClockContext.Provider value={clock}>{children}</ClockContext.Provider>
}
