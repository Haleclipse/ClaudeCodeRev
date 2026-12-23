import { feature } from 'bun:bundle'
import {
  STATUS_TAG,
  SUMMARY_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
  TOOL_USE_ID_TAG,
} from '../../constants/xml.js'
import { type AgentId, asAgentId } from '../../types/ids.js'
import { getAgentDisplayName } from '../../utils/agentOwnership.js'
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
  opts?: { isHousekeeping?: boolean; agentId?: AgentId },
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
<event>${escapeXml(content)}</event>${housekeepingSuffix}
</${TASK_NOTIFICATION_TAG}>`
  enqueuePendingNotification({
    value: message,
    mode: 'task-notification',
    priority: 'next',
    agentId: opts?.agentId,
  })
}

/**
 * Tell the agent that owns a task who stopped it.
 */
export function notifyOwnerAgentTaskStopped(task: {
  taskId: string
  toolUseId: string | undefined
  description: string
  ownerAgentId: string
  stopperAgentId?: string
}): void {
  const { taskId, toolUseId, description, ownerAgentId, stopperAgentId } = task
  const summary = `Task "${description}" was stopped by ${getAgentDisplayName(stopperAgentId)}`
  const toolUseIdLine = toolUseId
    ? `\n<${TOOL_USE_ID_TAG}>${escapeXml(toolUseId)}</${TOOL_USE_ID_TAG}>`
    : ''
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${escapeXml(taskId)}</${TASK_ID_TAG}>${toolUseIdLine}
<${STATUS_TAG}>stopped</${STATUS_TAG}>
<${SUMMARY_TAG}>${escapeXml(summary)}</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>`
  enqueuePendingNotification({
    value: message,
    mode: 'task-notification',
    priority: 'next',
    agentId: asAgentId(ownerAgentId),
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
