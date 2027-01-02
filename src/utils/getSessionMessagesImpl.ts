/**
 * Portable getSessionMessages for the Agent SDK: reads a transcript, rebuilds
 * the conversation chain and pages over its messages.
 */

import { readFile } from 'fs/promises'
import { isEnvTruthy } from './envUtils.js'
import {
  readTranscriptForLoad,
  resolveSessionFilePath,
  SKIP_PRECOMPACT_THRESHOLD,
  validateUuid,
} from './sessionStoragePortable.js'
import { jsonParse } from './slowOperations.js'

type MessageOptions = {
  dir?: string
  limit?: number
  offset?: number
  includeSystemMessages?: boolean
}

async function readTranscriptBuffer(
  filePath: string,
  fileSize: number,
): Promise<Buffer | null> {
  try {
    if (
      fileSize > SKIP_PRECOMPACT_THRESHOLD &&
      !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP)
    ) {
      return (await readTranscriptForLoad(filePath, fileSize)).postBoundaryBuf
    }
    return await readFile(filePath)
  } catch {
    return null
  }
}

function parseTranscriptBuffer(buffer: Buffer): any[] {
  const entries: any[] = []
  const NEWLINE = 0x0a
  const length = buffer.length
  let start = 0
  while (start < length) {
    let end = buffer.indexOf(NEWLINE, start)
    if (end === -1) end = length
    let lineStart = start
    while (lineStart < end && buffer[lineStart]! <= 0x20) lineStart++
    start = end + 1
    if (lineStart >= end) continue
    const line = buffer.toString('utf-8', lineStart, end)
    try {
      const entry = jsonParse(line)
      const type = entry.type
      if (
        (type === 'user' ||
          type === 'assistant' ||
          type === 'progress' ||
          type === 'system' ||
          type === 'attachment') &&
        typeof entry.uuid === 'string'
      ) {
        entries.push(entry)
      }
    } catch {}
  }
  return entries
}

function buildConversationChain(entries: any[]): any[] {
  const byUuid = new Map<string, any>()
  for (const entry of entries) byUuid.set(entry.uuid, entry)

  // Splice each compaction's preserved messages back into the chain: by the
  // ordered preservedMessages list when recorded, else by preservedSegment
  for (const entry of byUuid.values()) {
    if (entry.type !== 'system' || entry.subtype !== 'compact_boundary') {
      continue
    }
    const preserved = entry.compactMetadata?.preservedMessages
    const segment = entry.compactMetadata?.preservedSegment
    if (preserved) {
      if (
        preserved.uuids.length === 0 ||
        preserved.uuids.some((uuid: string) => !byUuid.has(uuid))
      ) {
        continue
      }
      let parentUuid = preserved.anchorUuid
      for (const uuid of preserved.uuids) {
        const message = byUuid.get(uuid)
        byUuid.set(uuid, { ...message, parentUuid })
        parentUuid = uuid
      }
      const headUuid = preserved.uuids[0],
        tailUuid = preserved.uuids.at(-1)
      for (const [uuid, child] of byUuid) {
        if (child.parentUuid === preserved.anchorUuid && uuid !== headUuid) {
          byUuid.set(uuid, { ...child, parentUuid: tailUuid })
        }
      }
    } else if (segment) {
      const head = byUuid.get(segment.headUuid)
      if (head) {
        byUuid.set(segment.headUuid, {
          ...head,
          parentUuid: segment.anchorUuid,
        })
      }
      for (const [uuid, child] of byUuid) {
        if (
          child.parentUuid === segment.anchorUuid &&
          uuid !== segment.headUuid
        ) {
          byUuid.set(uuid, { ...child, parentUuid: segment.tailUuid })
        }
      }
    }
  }

  const positions = new Map<string, number>()
  for (let i = 0; i < entries.length; i++) positions.set(entries[i].uuid, i)
  const parentUuids = new Set<string>()
  for (const entry of byUuid.values()) {
    if (entry.parentUuid) parentUuids.add(entry.parentUuid)
  }
  const leaves = [...byUuid.values()].filter(
    entry => !parentUuids.has(entry.uuid),
  )
  // From each leaf, walk up to the nearest user / assistant message
  const tips: any[] = []
  for (const leaf of leaves) {
    let current = leaf
    const visited = new Set<string>()
    while (current) {
      if (visited.has(current.uuid)) break
      visited.add(current.uuid)
      if (current.type === 'user' || current.type === 'assistant') {
        tips.push(current)
        break
      }
      current = current.parentUuid ? byUuid.get(current.parentUuid) : undefined
    }
  }
  if (tips.length === 0) return []

  const mainTips = tips.filter(
    entry => !entry.isSidechain && !entry.teamName && !entry.isMeta,
  )
  const latest = (candidates: any[]) =>
    candidates.reduce((best, entry) =>
      (positions.get(entry.uuid) ?? -1) > (positions.get(best.uuid) ?? -1)
        ? entry
        : best,
    )
  const tip = mainTips.length > 0 ? latest(mainTips) : latest(tips)

  const chain: any[] = []
  const seen = new Set<string>()
  let current = byUuid.get(tip.uuid)
  while (current) {
    if (seen.has(current.uuid)) break
    seen.add(current.uuid)
    chain.push(current)
    current = current.parentUuid ? byUuid.get(current.parentUuid) : undefined
  }
  chain.reverse()
  return recoverParallelToolResults(byUuid, chain, seen)
}

function getAssistantMessageId(entry: any): string | undefined {
  if (entry.type !== 'assistant') return undefined
  const message = entry.message
  if (typeof message !== 'object' || message === null) return undefined
  const id = message.id
  return typeof id === 'string' ? id : undefined
}

function isToolResultMessage(entry: any): boolean {
  if (entry.type !== 'user' || !entry.parentUuid) return false
  const message = entry.message
  if (typeof message !== 'object' || message === null) return false
  const content = message.content
  if (!Array.isArray(content)) return false
  return content.some(
    block =>
      typeof block === 'object' &&
      block !== null &&
      block.type === 'tool_result',
  )
}

/**
 * Parallel tool calls are separate assistant entries sharing a message.id, so
 * the single parent walk keeps only one branch. Put the siblings and their tool
 * results back after the last chain member of each group.
 */
function recoverParallelToolResults(
  byUuid: Map<string, any>,
  chain: any[],
  seen: Set<string>,
): any[] {
  const chainAssistants = chain.filter(entry => entry.type === 'assistant')
  if (chainAssistants.length === 0) return chain

  // Later entries overwrite earlier ones: the anchor is the last of its group
  const anchors = new Map<string, any>()
  for (const assistant of chainAssistants) {
    const messageId = getAssistantMessageId(assistant)
    if (messageId) anchors.set(messageId, assistant)
  }

  const siblings = new Map<string, any[]>()
  const toolResults = new Map<string, any[]>()
  for (const entry of byUuid.values()) {
    const messageId = getAssistantMessageId(entry)
    if (messageId) {
      const group = siblings.get(messageId)
      if (group) group.push(entry)
      else siblings.set(messageId, [entry])
    } else if (isToolResultMessage(entry)) {
      const parentUuid = entry.parentUuid
      const results = toolResults.get(parentUuid)
      if (results) results.push(entry)
      else toolResults.set(parentUuid, [entry])
    }
  }

  const processed = new Set<string>()
  const inserts = new Map<string, any[]>()
  let recoveredCount = 0
  for (const assistant of chainAssistants) {
    const messageId = getAssistantMessageId(assistant)
    if (!messageId || processed.has(messageId)) continue
    processed.add(messageId)
    const group = siblings.get(messageId) ?? [assistant]
    const missingSiblings = group.filter(entry => !seen.has(entry.uuid))
    const missingResults: any[] = []
    for (const member of group) {
      const results = toolResults.get(member.uuid)
      if (!results) continue
      for (const result of results) {
        if (!seen.has(result.uuid)) missingResults.push(result)
      }
    }
    if (missingSiblings.length === 0 && missingResults.length === 0) continue

    const byTimestamp = (a: any, b: any) =>
      (a.timestamp ?? '').localeCompare(b.timestamp ?? '')
    missingSiblings.sort(byTimestamp)
    missingResults.sort(byTimestamp)
    const anchor = anchors.get(messageId)
    const recovered = [...missingSiblings, ...missingResults]
    for (const entry of recovered) seen.add(entry.uuid)
    recoveredCount += recovered.length
    inserts.set(anchor.uuid, recovered)
  }
  if (recoveredCount === 0) return chain

  const result: any[] = []
  for (const entry of chain) {
    result.push(entry)
    const recovered = inserts.get(entry.uuid)
    if (recovered) result.push(...recovered)
  }
  return result
}

function isVisibleMessage(entry: any, includeSystemMessages: boolean): boolean {
  if (entry.type === 'user' || entry.type === 'assistant') {
    // conversation messages are always returned
  } else if (entry.type === 'system' && includeSystemMessages) {
    // system messages only on request
  } else {
    return false
  }
  if (entry.isMeta) return false
  if (entry.isSidechain) return false
  if (entry.teamName) return false
  return true
}

// parentToolUseId: the tool use that spawned the subagent the entry is from
export function toSessionMessage(entry: any, parentToolUseId?: string) {
  return {
    type: entry.type,
    uuid: entry.uuid,
    session_id: entry.sessionId,
    message: entry.message,
    parent_tool_use_id: parentToolUseId ?? null,
    timestamp: entry.timestamp,
  }
}

export function paginateMessages<T>(
  messages: T[],
  options?: { limit?: number; offset?: number },
): T[] {
  const offset = options?.offset ?? 0
  if (options?.limit !== undefined && options.limit > 0) {
    return messages.slice(offset, offset + options.limit)
  }
  if (offset > 0) return messages.slice(offset)
  return messages
}

/** getSessionMessages over entries that are already parsed (SessionStore) */
export function getSessionMessagesFromEntries(
  entries: unknown[],
  options?: MessageOptions,
) {
  const transcript: any[] = []
  for (const item of entries) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as any
    const type = entry.type
    if (
      (type === 'user' ||
        type === 'assistant' ||
        type === 'progress' ||
        type === 'system' ||
        type === 'attachment') &&
      typeof entry.uuid === 'string'
    ) {
      transcript.push(entry)
    }
  }
  return entriesToSessionMessages(transcript, options)
}

function entriesToSessionMessages(entries: any[], options?: MessageOptions) {
  const chain = buildConversationChain(entries)
  const includeSystemMessages = options?.includeSystemMessages ?? false
  const visible = chain.filter(entry =>
    isVisibleMessage(entry, includeSystemMessages),
  )
  const messages = visible.map(entry => toSessionMessage(entry))
  return paginateMessages(messages, options)
}

export async function getSessionMessagesImpl(
  sessionId: string,
  options?: MessageOptions,
) {
  if (!validateUuid(sessionId)) return []
  const resolved = await resolveSessionFilePath(sessionId, options?.dir)
  if (!resolved) return []
  const buffer = await readTranscriptBuffer(
    resolved.filePath,
    resolved.fileSize,
  )
  if (!buffer) return []
  return entriesToSessionMessages(parseTranscriptBuffer(buffer), options)
}
