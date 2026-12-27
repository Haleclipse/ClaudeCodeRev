/**
 * Scroll diagnostics recorder: wheel input events and drain output events in
 * a bounded ring, plus the latest viewport position. Recording is switched off.
 * A separate probe, switched on by /scroll-speed, keeps the kind of the latest
 * wheel event and can ask for preview text in the transcript.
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
let probeActive = false
let demoRulerShown = false
let lastProbeInput: { wheelMode: boolean } | null = null
const probeListeners = new Set<() => void>()

/** Switch the probe on or off. The preview text is asked for while the probe
 *  is on unless `demoRuler` is false. */
export function setScrollProbeActive(
  active: boolean,
  options?: { demoRuler?: boolean },
): void {
  const showDemoRuler = active && (options?.demoRuler ?? true)
  if (probeActive === active && demoRulerShown === showDemoRuler) return
  probeActive = active
  demoRulerShown = showDemoRuler
  if (!active) lastProbeInput = null
  for (const listener of probeListeners) listener()
}

export function subscribeScrollProbe(listener: () => void): () => void {
  probeListeners.add(listener)
  return () => probeListeners.delete(listener)
}

export function getLastProbeInput(): { wheelMode: boolean } | null {
  return lastProbeInput
}

export function isScrollProbeActive(): boolean {
  return probeActive
}

export function isScrollDemoRulerShown(): boolean {
  return demoRulerShown
}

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
  if (probeActive) {
    lastProbeInput = { wheelMode: wheel.wheelMode }
    for (const listener of probeListeners) listener()
  }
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
