import { feature } from 'bun:bundle'
import {
  SUMMARY_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
} from '../../constants/xml.js'
import { enqueuePendingNotification } from '../../utils/messageQueueManager.js'
import { escapeXml } from '../../utils/xml.js'
import {
  isAgentPushEnabled,
  PUSH_NOTIFICATION_TOOL_NAME,
} from '../PushNotificationTool/prompt.js'

export function enqueueMonitorEvent(
  description: string,
  content: string,
  taskId?: string,
  opts?: { isHousekeeping?: boolean },
): void {
  const taskIdLine = taskId
    ? `\n<${TASK_ID_TAG}>${escapeXml(taskId)}</${TASK_ID_TAG}>`
    : ''
  // Housekeeping suffix: appended unless opts.isHousekeeping, and only when
  // agent push is enabled.
  const housekeepingSuffix =
    !opts?.isHousekeeping &&
    feature('KAIROS_PUSH_NOTIFICATION') &&
    isAgentPushEnabled()
      ? `\nIf this event is something the user would act on now, send a ${PUSH_NOTIFICATION_TOOL_NAME}. Routine or benign output doesn't need one.`
      : ''
  const message = `<${TASK_NOTIFICATION_TAG}>${taskIdLine}
<${SUMMARY_TAG}>Monitor event: "${escapeXml(description)}"</${SUMMARY_TAG}>
<event>${escapeXml(content)}</event>
</${TASK_NOTIFICATION_TAG}>${housekeepingSuffix}`
  enqueuePendingNotification({
    value: message,
    mode: 'task-notification',
    priority: 'next',
  })
}

export type LineBatcher = {
  onData: (chunk: string) => void
  flush: (final?: boolean) => void
}

export function createLineBatcher(
  onBatch: (batch: string) => void,
  schedule: (flush: () => void) => () => void = flush => {
    const timer = setTimeout(flush, BATCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  },
): LineBatcher {
  let partial = ''
  let pending: string[] = []
  let cancelScheduled: (() => void) | null = null

  function flush(final?: boolean): void {
    if (cancelScheduled) {
      cancelScheduled()
      cancelScheduled = null
    }
    if (final && partial.trim()) {
      let line = partial.trim()
      if (line.length > MAX_EVENT_LINE_LENGTH) {
        line = line.slice(0, MAX_EVENT_LINE_LENGTH) + '...(truncated)'
      }
      pending.push(line)
      partial = ''
    }
    if (pending.length === 0) return
    let batch = pending.join('\n')
    if (batch.length > MAX_BATCH_LENGTH) {
      batch = batch.slice(0, MAX_BATCH_LENGTH) + '\n...(truncated)'
    }
    pending = []
    onBatch(batch)
  }

  function onData(chunk: string): void {
    partial += chunk
    if (partial.length > MAX_PARTIAL_BUFFER) {
      partial = partial.slice(-MAX_PARTIAL_BUFFER)
    }
    let newline: number
    while ((newline = partial.indexOf('\n')) !== -1) {
      let line = partial.slice(0, newline).trim()
      partial = partial.slice(newline + 1)
      if (line) {
        if (line.length > MAX_EVENT_LINE_LENGTH) {
          line = line.slice(0, MAX_EVENT_LINE_LENGTH) + '...(truncated)'
        }
        pending.push(line)
      }
    }
    if (pending.length > 0 && !cancelScheduled) {
      cancelScheduled = schedule(flush)
    }
  }

  return { onData, flush }
}

export type TokenBucket = {
  tryConsume: () => boolean
}

export function createTokenBucket(
  capacity: number,
  refillIntervalMs: number,
  now: () => number = Date.now,
): TokenBucket {
  let tokens = capacity
  let lastRefill = now()

  function refill(): void {
    const current = now()
    const intervals = Math.floor((current - lastRefill) / refillIntervalMs)
    if (intervals > 0) {
      tokens = Math.min(capacity, tokens + intervals)
      lastRefill += intervals * refillIntervalMs
    }
  }

  return {
    tryConsume() {
      refill()
      if (tokens > 0) {
        tokens--
        return true
      }
      return false
    },
  }
}

export const EVENT_BUCKET_CAPACITY = 10
export const EVENT_REFILL_INTERVAL_MS = 2000
export const MAX_SUPPRESSION_MS = 30_000
const MAX_EVENT_LINE_LENGTH = 500
const MAX_BATCH_LENGTH = 3000
const BATCH_DEBOUNCE_MS = 200
const MAX_PARTIAL_BUFFER = 1024 * 1024
