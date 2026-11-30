import {
  addSessionCronTask,
  getSessionCronTasks,
  setScheduledTasksEnabled,
} from '../bootstrap/state.js'
import {
  CRON_CREATE_TOOL_NAME,
  CRON_DELETE_TOOL_NAME,
  isKairosCronEnabled,
} from '../tools/ScheduleCronTool/prompt.js'
import type { Message } from '../types/message.js'
import { getCronJitterConfig } from './cronJitterConfig.js'
import { oneShotJitteredNextCronRunMs } from './cronTasks.js'
import { logForDebugging } from './debug.js'
import { logError } from './log.js'

/**
 * Re-create the session-scoped cron tasks a resumed transcript had scheduled
 * (CronCreate calls that were not durable, deleted, or expired).
 */
export function resurrectSessionCronsFromMessages(messages: Message[]): void {
  try {
    resurrectSessionCrons(collectCronToolHistory(messages))
  } catch (e) {
    logError(e)
  }
}

type CronToolHistory = {
  calls: Array<{
    toolUseId: string
    input: Record<string, unknown>
    createdAt: number
  }>
  results: Map<string, Record<string, unknown>>
  deletedCronIds: Set<string>
}

function collectCronToolHistory(messages: Message[]): CronToolHistory {
  const calls: CronToolHistory['calls'] = []
  const results = new Map<string, Record<string, unknown>>()
  const deletedCronIds = new Set<string>()
  for (const message of messages) {
    if (message.type === 'assistant') {
      const content = message.message.content
      if (!Array.isArray(content)) continue
      const createdAt = Date.parse(message.timestamp)
      for (const block of content) {
        if (block.type !== 'tool_use') continue
        const input = isRecord(block.input) ? block.input : {}
        if (block.name === CRON_CREATE_TOOL_NAME) {
          calls.push({ toolUseId: block.id, input, createdAt })
        } else if (block.name === CRON_DELETE_TOOL_NAME) {
          if (typeof input.id === 'string') deletedCronIds.add(input.id)
        }
      }
    } else if (message.type === 'user') {
      const content = message.message.content
      if (!Array.isArray(content)) continue
      const toolUseResult = message.toolUseResult
      if (!isRecord(toolUseResult)) continue
      for (const block of content) {
        if (block.type === 'tool_result' && !block.is_error) {
          results.set(block.tool_use_id, toolUseResult)
        }
      }
    }
  }
  return { calls, results, deletedCronIds }
}

function resurrectSessionCrons({
  calls,
  results,
  deletedCronIds,
}: CronToolHistory): void {
  if (!isKairosCronEnabled()) return
  const now = Date.now()
  const jitterConfig = getCronJitterConfig()
  const existingIds = new Set(getSessionCronTasks().map(task => task.id))
  let resurrected = 0
  for (const call of calls) {
    const result = results.get(call.toolUseId)
    if (!result || typeof result.id !== 'string') continue
    if (result.durable === true) continue
    if (deletedCronIds.has(result.id) || existingIds.has(result.id)) continue
    const cron = call.input.cron
    const prompt = call.input.prompt
    if (typeof cron !== 'string' || typeof prompt !== 'string') continue
    const recurring = result.recurring !== false
    if (recurring) {
      if (
        jitterConfig.recurringMaxAgeMs !== 0 &&
        now - call.createdAt >= jitterConfig.recurringMaxAgeMs
      ) {
        continue
      }
    } else {
      const nextRunMs = oneShotJitteredNextCronRunMs(
        cron,
        call.createdAt,
        result.id,
        jitterConfig,
      )
      if (nextRunMs === null || nextRunMs < now) continue
    }
    addSessionCronTask({
      id: result.id,
      cron,
      prompt,
      createdAt: call.createdAt,
      recurring,
    })
    resurrected++
  }
  if (resurrected > 0) {
    setScheduledTasksEnabled(true)
    logForDebugging(`resume: resurrected ${resurrected} session cron task(s)`)
  }
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null
}
