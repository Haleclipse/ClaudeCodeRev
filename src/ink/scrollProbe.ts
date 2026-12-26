/**
 * Scroll diagnostics recorder: wheel input events and drain output events in
 * a bounded ring, plus the latest viewport position. Recording is switched off.
 */

import type { ScrollBoxHandle } from './components/ScrollBox.js'

type ScrollProbeEvent =
  | {
      kind: 'in'
      ts: number
      dir: 1 | -1
      step: number
      flip: boolean
      gap: number
      mult: number
      wheelMode: boolean
      burst: number
      jbBypass: boolean
    }
  | {
      kind: 'out'
      ts: number
      applied: number
      remaining: number
      algo: 'adaptive' | 'proportional'
    }

type ScrollProbePosition = { top: number; height: number; viewport: number }

type WheelSnapshot = {
  pendingFlip: boolean
  mult: number
  wheelMode: boolean
  burstCount: number
  jbBypass: boolean
}

let enabled = false
let events: ScrollProbeEvent[] = []
let position: ScrollProbePosition | null = null
let lastInputTs = 0
let snapshot = { enabled, events, position }
const listeners = new Set<() => void>()

function publish(): void {
  snapshot = { enabled, events, position }
  for (const listener of listeners) listener()
}

export function recordScrollInput(
  dir: 1 | -1,
  step: number,
  wheel: WheelSnapshot,
  now: number,
): void {
  if (!enabled) return
  const gap = lastInputTs === 0 ? Infinity : now - lastInputTs
  lastInputTs = now
  pushEvent({
    kind: 'in',
    ts: now,
    dir,
    step,
    flip: wheel.pendingFlip && step === 0,
    gap,
    mult: wheel.mult,
    wheelMode: wheel.wheelMode,
    burst: wheel.burstCount,
    jbBypass: wheel.jbBypass,
  })
}

export function recordScrollDrain(
  applied: number,
  remaining: number,
  algo: 'adaptive' | 'proportional',
): void {
  if (!enabled) return
  pushEvent({
    kind: 'out',
    ts: performance.now(),
    applied,
    remaining,
    algo,
  })
}

export function recordViewport(box: ScrollBoxHandle): void {
  if (!enabled) return
  position = {
    top: box.getScrollTop(),
    height: box.getScrollHeight(),
    viewport: box.getViewportHeight(),
  }
}

// The ring keeps the newest 256 events.
function pushEvent(event: ScrollProbeEvent): void {
  events =
    events.length >= 256 ? [...events.slice(-255), event] : [...events, event]
  publish()
}
