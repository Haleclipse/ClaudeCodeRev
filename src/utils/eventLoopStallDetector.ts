import instances from '../ink/instances.js'
import { logEvent } from '../services/analytics/index.js'
import { logForDebugging } from './debug.js'

const CHECK_INTERVAL_MS = 200
// Lag beyond the expected interval that counts as a stall.
const STALL_THRESHOLD_MS = 500
// Stalls longer than this are reported as likely sleep/wake.
const SLEEP_WAKE_THRESHOLD_MS = 5000

let timer: ReturnType<typeof setInterval> | null = null
let lastTickAt = 0
let totalStalls = 0
let cumulativeStallMs = 0
let tickCount = 0

function getMemorySnapshot(): {
  rss_mb: number
  heap_used_mb: number
  ext_mb: number
} {
  const usage = process.memoryUsage()
  return {
    rss_mb: Math.round(usage.rss / 1024 / 1024),
    heap_used_mb: Math.round(usage.heapUsed / 1024 / 1024),
    ext_mb: Math.round(usage.external / 1024 / 1024),
  }
}

/**
 * Samples the event loop every CHECK_INTERVAL_MS (unref'd interval). When the
 * actual interval exceeds the expected one by more than STALL_THRESHOLD_MS,
 * logs a warning and tengu_event_loop_stall; stalls over
 * SLEEP_WAKE_THRESHOLD_MS are flagged likely_sleep and re-assert the stdout
 * Ink instance's terminal modes. Idempotent.
 */
export function startEventLoopStallDetector(): void {
  if (timer !== null) return
  lastTickAt = Date.now()
  logForDebugging(
    `[event-loop-stall] detector started (interval=${CHECK_INTERVAL_MS}ms, threshold=${STALL_THRESHOLD_MS}ms)`,
  )
  timer = setInterval(() => {
    const now = Date.now()
    const actualInterval = now - lastTickAt
    const stallMs = actualInterval - CHECK_INTERVAL_MS
    tickCount++
    if (stallMs > STALL_THRESHOLD_MS) {
      totalStalls++
      cumulativeStallMs += stallMs
      const likelySleep = stallMs > SLEEP_WAKE_THRESHOLD_MS
      const memory = getMemorySnapshot()
      logForDebugging(
        `[event-loop-stall] blocked for ${stallMs}ms (expected ${CHECK_INTERVAL_MS}ms, actual ${actualInterval}ms). Total stalls: ${totalStalls}, cumulative: ${cumulativeStallMs}ms${likelySleep ? ' [likely sleep/wake]' : ''} rss=${memory.rss_mb}MB heap=${memory.heap_used_mb}MB ext=${memory.ext_mb}MB`,
        { level: 'warn' },
      )
      logEvent('tengu_event_loop_stall', {
        stall_duration_ms: stallMs,
        expected_interval_ms: CHECK_INTERVAL_MS,
        actual_interval_ms: actualInterval,
        total_stalls: totalStalls,
        cumulative_stall_ms: cumulativeStallMs,
        likely_sleep: likelySleep,
        ...memory,
      })
      if (likelySleep) {
        instances.get(process.stdout)?.reassertTerminalModes(true)
      }
    }
    lastTickAt = now
  }, CHECK_INTERVAL_MS)
  timer.unref()
}
