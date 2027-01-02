/**
 * listSubagents / getSubagentMessages for the Agent SDK on the local
 * transcript files.
 */

import { readdir, readFile } from 'fs/promises'
import { join } from 'path'
import {
  paginateMessages,
  toSessionMessage,
} from './getSessionMessagesImpl.js'
import {
  resolveSessionFilePath,
  validateUuid,
} from './sessionStoragePortable.js'
import { jsonParse } from './slowOperations.js'

async function resolveSubagentsDir(
  sessionId: string,
  dir?: string,
): Promise<string | null> {
  const resolved = await resolveSessionFilePath(sessionId, dir)
  if (!resolved) return null
  const sessionDir = resolved.filePath.replace(/\.jsonl$/, '')
  return join(sessionDir, 'subagents')
}

async function collectSubagentFiles(
  subagentsDir: string,
): Promise<Array<{ agentId: string; filePath: string }>> {
  const files: Array<{ agentId: string; filePath: string }> = []
  async function walk(dir: string): Promise<void> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (
        entry.isFile() &&
        entry.name.startsWith('agent-') &&
        entry.name.endsWith('.jsonl')
      ) {
        const agentId = entry.name.slice(6, -6)
        files.push({ agentId, filePath: join(dir, entry.name) })
      } else if (entry.isDirectory()) {
        await walk(join(dir, entry.name))
      }
    }
  }
  await walk(subagentsDir)
  return files
}

function parseSubagentBuffer(buffer: Buffer): any[] {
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
        (type === 'user' || type === 'assistant') &&
        typeof entry.uuid === 'string'
      ) {
        entries.push(entry)
      }
    } catch {}
  }
  return entries
}

function buildSubagentChain(entries: any[]): any[] {
  if (entries.length === 0) return []
  const byUuid = new Map<string, any>()
  for (const entry of entries) byUuid.set(entry.uuid, entry)
  const leaf = entries.findLast(
    entry => entry.type === 'user' || entry.type === 'assistant',
  )
  if (!leaf) return []
  const chain: any[] = []
  const seen = new Set<string>()
  let current = leaf
  while (current) {
    if (seen.has(current.uuid)) break
    seen.add(current.uuid)
    chain.push(current)
    current = current.parentUuid ? byUuid.get(current.parentUuid) : undefined
  }
  chain.reverse()
  return chain
}

export async function listSubagentsImpl(
  sessionId: string,
  options?: { dir?: string },
): Promise<string[]> {
  if (!validateUuid(sessionId)) return []
  const subagentsDir = await resolveSubagentsDir(sessionId, options?.dir)
  if (!subagentsDir) return []
  const files = await collectSubagentFiles(subagentsDir)
  return files.map(file => file.agentId)
}

export async function getSubagentMessagesImpl(
  sessionId: string,
  agentId: string,
  options?: { dir?: string; limit?: number; offset?: number },
) {
  if (!validateUuid(sessionId)) return []
  if (!agentId) return []
  const subagentsDir = await resolveSubagentsDir(sessionId, options?.dir)
  if (!subagentsDir) return []
  const files = await collectSubagentFiles(subagentsDir)
  const file = files.find(candidate => candidate.agentId === agentId)
  if (!file) return []
  let buffer: Buffer
  try {
    buffer = await readFile(file.filePath)
  } catch {
    return []
  }
  // The metadata sidecar names the spawning tool use; it may be missing
  let toolUseId: string | undefined
  try {
    const metaPath = file.filePath.replace(/\.jsonl$/, '.meta.json')
    toolUseId = jsonParse(await readFile(metaPath, 'utf-8')).toolUseId
  } catch {}
  return subagentBufferToMessages(buffer, options, toolUseId)
}

export function subagentBufferToMessages(
  buffer: Buffer,
  options?: { limit?: number; offset?: number },
  toolUseId?: string,
) {
  if (buffer.length === 0) return []
  const entries = parseSubagentBuffer(buffer)
  const chain = buildSubagentChain(entries)
  const messages = chain
    .filter(entry => entry.type === 'user' || entry.type === 'assistant')
    .map(entry => toSessionMessage(entry, toolUseId))
  return paginateMessages(messages, options)
}
