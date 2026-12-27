/**
 * Input filtering for JetBrains terminals (the scroll wheel config's
 * `jediTerm`). Arrow-key presses arriving right after a wheel event
 * are dropped. Once that has happened, or when one of the
 * INTELLIJ_TERMINAL_COMMAND_BLOCKS variables is set, a wheelup shortly after a
 * wheeldown is turned into a wheeldown.
 */

import type { ParsedInput } from './parse-keypress.js'
import { getScrollWheelConfig } from './scrollWheelConfig.js'

// Sticky once set: correct wheelup events that follow a wheeldown
let correctWheel = false
// The scroll bug has been reported to the UI
let bugReported = false
// Spurious arrows seen in the current scroll
let bugInScroll = false
// Spurious arrows dropped since the count was last taken
let swallowedArrows = 0

const ARROW_AFTER_WHEEL_MS = 75
const WHEELUP_BOUNCE_MS = 250
// Wheel events further apart than this start a new scroll
export const JEDITERM_SCROLL_GAP_MS = 200

export type JediTermState = {
  lastWheelTime: number
  lastWheelDownTime: number
}

function recordSwallowedArrow(): void {
  correctWheel = true
  bugInScroll = true
  swallowedArrows++
}

function resetScrollState(): void {
  bugInScroll = false
  swallowedArrows = 0
}

export function takeSwallowedArrows(): number {
  const count = swallowedArrows
  swallowedArrows = 0
  return count
}

export function isWheelCorrectionOn(): boolean {
  if (correctWheel) return true
  if (
    process.env.INTELLIJ_TERMINAL_COMMAND_BLOCKS_REWORKED !== undefined ||
    process.env.INTELLIJ_TERMINAL_COMMAND_BLOCKS !== undefined
  ) {
    correctWheel = true
    return true
  }
  return false
}

export function isScrollBugInProgress(): boolean {
  return bugInScroll
}

export function createJediTermState(): JediTermState {
  return { lastWheelTime: 0, lastWheelDownTime: 0 }
}

/**
 * Filters one batch of parsed input. Returns the batch itself when nothing
 * changes. `onBug` is called for the first arrow dropped by this process.
 */
export function filterJediTermInput(
  state: JediTermState,
  events: ParsedInput[],
  now: number,
  onBug: () => void,
): ParsedInput[] {
  if (!getScrollWheelConfig().jediTerm) {
    resetScrollState()
    return events
  }
  let out: ParsedInput[] | null = null
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!
    if (event.kind !== 'key') {
      out?.push(event)
      continue
    }
    if (event.name === 'wheelup' || event.name === 'wheeldown') {
      if (now - state.lastWheelTime > JEDITERM_SCROLL_GAP_MS) {
        state.lastWheelDownTime = 0
        resetScrollState()
      }
      state.lastWheelTime = now
      if (event.name === 'wheeldown') state.lastWheelDownTime = now
      if (
        event.name === 'wheelup' &&
        now - state.lastWheelDownTime < WHEELUP_BOUNCE_MS &&
        isWheelCorrectionOn()
      ) {
        out ??= events.slice(0, i)
        out.push({ ...event, name: 'wheeldown' })
        continue
      }
      out?.push(event)
      continue
    }
    if (
      (event.name === 'up' || event.name === 'down') &&
      !event.ctrl &&
      !event.meta &&
      !event.shift &&
      !event.isPasted &&
      now - state.lastWheelTime < ARROW_AFTER_WHEEL_MS
    ) {
      if (!bugReported) {
        bugReported = true
        onBug()
      }
      recordSwallowedArrow()
      out ??= events.slice(0, i)
      continue
    }
    out?.push(event)
  }
  return out ?? events
}
