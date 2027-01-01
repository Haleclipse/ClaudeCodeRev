// Self-paced /loop wakeups (ScheduleWakeup). Each wakeup is a one-shot,
// session-only cron task of kind 'loop' pinned to a wall-clock minute; a new
// wakeup for the same prompt replaces the pending one. Consecutive wakeups
// for one prompt form a chain whose age is capped by recurringMaxAgeMs.
// Gated on tengu_kairos_loop_dynamic.

import {
  addSessionCronTask,
  deleteLoopChainStartedAt,
  getLoopChainStartedAt,
  getSessionCronTasks,
  removeSessionCronTasks,
  setLoopChainStartedAt,
  setScheduledTasksEnabled,
} from '../bootstrap/state.js'
import {
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { getCronJitterConfig } from './cronJitterConfig.js'
import { PROMPT_CACHE_TTL_MS } from './cronTasks.js'
import { logForDebugging } from './debug.js'

export const MIN_LOOP_DELAY_SECONDS = 60
export const MAX_LOOP_DELAY_SECONDS = 3600

export type LoopWakeupResult = {
  scheduledFor: number
  clampedDelaySeconds: number
  wasClamped: boolean
}

export function isLoopDynamicEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_kairos_loop_dynamic', false)
}

/**
 * Schedule the next /loop wakeup for `prompt`. Returns null without
 * scheduling once the loop chain has reached recurringMaxAgeMs.
 */
export function scheduleLoopWakeup(
  delaySeconds: number,
  prompt: string,
  reason?: string,
): LoopWakeupResult | null {
  removePendingLoopWakeups(prompt)
  const now = Date.now()
  const chain = getLoopChainStartedAt(prompt)
  // A gap longer than the maximum delay since the last scheduled wakeup
  // starts a new chain.
  const chainLapsed =
    chain !== undefined &&
    now > chain.lastScheduledFor + MAX_LOOP_DELAY_SECONDS * 1000
  const startedAt = chain === undefined || chainLapsed ? now : chain.startedAt
  const maxAgeMs = getCronJitterConfig().recurringMaxAgeMs
  if (maxAgeMs > 0 && now - startedAt >= maxAgeMs) {
    if (!chain?.agedOut) {
      setLoopChainStartedAt(prompt, {
        startedAt,
        lastScheduledFor:
          now - (MAX_LOOP_DELAY_SECONDS - MIN_LOOP_DELAY_SECONDS) * 1000,
        agedOut: true,
      })
      logEvent('tengu_loop_dynamic_wakeup_aged_out', {
        loop_age_ms: now - startedAt,
        max_age_ms: maxAgeMs,
      })
      logFeatureSad('loop_schedule_wakeup', 'loop_wakeup_aged_out')
    }
    return null
  }
  const { clamped, wasClamped, targetMs, createdAt, target } =
    computeWakeupTarget(delaySeconds)
  const cron = `${target.getMinutes()} ${target.getHours()} * * *`
  addSessionCronTask({
    id: makeLoopShortId(),
    cron,
    prompt,
    createdAt,
    kind: 'loop',
  })
  setLoopChainStartedAt(prompt, { startedAt, lastScheduledFor: targetMs })
  setScheduledTasksEnabled(true)
  logEvent('tengu_loop_dynamic_wakeup_scheduled', {
    chosen_delay_seconds: Number.isFinite(delaySeconds) ? delaySeconds : 0,
    clamped_delay_seconds: clamped,
    was_clamped: wasClamped,
    reason:
      reason !== undefined
        ? (reason.slice(
            0,
            200,
          ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
        : undefined,
  })
  logFeatureOk('loop_schedule_wakeup')
  return { scheduledFor: targetMs, clampedDelaySeconds: clamped, wasClamped }
}

/**
 * Clamp the requested delay to [MIN, MAX] seconds and round the fire time up
 * to the next whole minute (cron resolution). For delays within the prompt
 * cache TTL, pull the target back a minute at a time until it is at most
 * PROMPT_CACHE_TTL_MS - cacheLeadMs away, never below the minimum delay.
 */
function computeWakeupTarget(delaySeconds: number): {
  clamped: number
  wasClamped: boolean
  targetMs: number
  createdAt: number
  target: Date
} {
  let requested: number
  if (Number.isNaN(delaySeconds)) requested = MIN_LOOP_DELAY_SECONDS
  else if (delaySeconds === Infinity) requested = MAX_LOOP_DELAY_SECONDS
  else if (delaySeconds === -Infinity) requested = MIN_LOOP_DELAY_SECONDS
  else requested = Math.round(delaySeconds)
  const clamped = Math.max(
    MIN_LOOP_DELAY_SECONDS,
    Math.min(MAX_LOOP_DELAY_SECONDS, requested),
  )
  const wasClamped = !Number.isFinite(delaySeconds) || requested !== clamped
  const now = Date.now()
  const rawTargetMs = now + clamped * 1000
  let targetMs = roundUpToMinute(rawTargetMs)
  const cacheLeadMs = getCronJitterConfig().cacheLeadMs
  if (cacheLeadMs > 0 && clamped * 1000 <= PROMPT_CACHE_TTL_MS) {
    const maxAheadMs = PROMPT_CACHE_TTL_MS - cacheLeadMs
    while (
      targetMs - now > maxAheadMs &&
      targetMs - 60_000 >= now + MIN_LOOP_DELAY_SECONDS * 1000
    ) {
      targetMs -= 60_000
    }
  }
  const target = new Date(targetMs)
  const createdAt = rawTargetMs < targetMs ? rawTargetMs : targetMs - 1
  return { clamped, wasClamped, targetMs, createdAt, target }
}

function roundUpToMinute(ms: number): number {
  const d = new Date(ms)
  if (d.getSeconds() > 0 || d.getMilliseconds() > 0) {
    d.setMinutes(d.getMinutes() + 1)
  }
  d.setSeconds(0, 0)
  return d.getTime()
}

/** 8 hex chars from a random u32. */
export function makeLoopShortId(): string {
  return Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, '0')
}

function removePendingLoopWakeups(prompt: string): void {
  const ids = getSessionCronTasks()
    .filter(t => t.kind === 'loop' && t.prompt === prompt)
    .map(t => t.id)
  if (ids.length === 0) return
  removeSessionCronTasks(ids)
}

/** Whether a /loop wakeup is scheduled in this session. */
export function hasPendingLoopWakeup(): boolean {
  return getSessionCronTasks().some(t => t.kind === 'loop')
}

/**
 * Cancel every pending /loop wakeup and drop the chain records for their
 * prompts. Returns the number of wakeups cancelled.
 */
export function cancelAllPendingLoopSessionCrons(): number {
  const tasks = getSessionCronTasks().filter(t => t.kind === 'loop')
  if (tasks.length === 0) return 0
  removeSessionCronTasks(tasks.map(t => t.id))
  for (const task of tasks) deleteLoopChainStartedAt(task.prompt)
  logForDebugging(
    `[loop/dynamic] cancelled ${tasks.length} pending loop wakeup(s) on user abort`,
  )
  logFeatureOk('loop_cancel_all')
  return tasks.length
}
