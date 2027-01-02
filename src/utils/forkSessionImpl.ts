/**
 * forkSession for the Agent SDK: copies the main chain of a transcript into a
 * new session with fresh UUIDs.
 */

import { randomUUID } from 'crypto'
import { join } from 'path'
import { getConfigFs } from './configFs.js'
import { getWorktreePathsPortable } from './getWorktreePathsPortable.js'
import {
  canonicalizePath,
  extractFirstPromptFromEntries,
  extractFirstPromptFromHead,
  extractLastJsonStringField,
  getProjectsDir,
  listProjectDirCandidates,
  LITE_READ_BUF_SIZE,
  validateUuid,
  writeJsonlEntries,
} from './sessionStoragePortable.js'
import { jsonParse } from './slowOperations.js'

type ForkOptions = {
  dir?: string
  upToMessageId?: string
  title?: string
}

type ParsedSession = {
  transcript: any[]
  contentReplacements: unknown[]
}

async function findSessionSource(
  sessionId: string,
  dir?: string,
): Promise<{ buf: Buffer; projectDir: string } | null> {
  const fileName = `${sessionId}.jsonl`
  async function tryProjectDir(projectDir: string) {
    try {
      const buf = await getConfigFs().readBytes(join(projectDir, fileName))
      if (buf.length === 0) return null
      return { buf, projectDir }
    } catch {
      return null
    }
  }
  if (dir) {
    const canonical = await canonicalizePath(dir)
    for (const projectDir of await listProjectDirCandidates(canonical)) {
      const source = await tryProjectDir(projectDir)
      if (source) return source
    }
    let worktreePaths: string[]
    try {
      worktreePaths = await getWorktreePathsPortable(canonical)
    } catch {
      worktreePaths = []
    }
    for (const worktreePath of worktreePaths) {
      if (worktreePath === canonical) continue
      for (const projectDir of await listProjectDirCandidates(worktreePath)) {
        const source = await tryProjectDir(projectDir)
        if (source) return source
      }
    }
    return null
  }
  const projectsDir = getProjectsDir()
  let projectNames: string[]
  try {
    projectNames = await getConfigFs().list(projectsDir)
  } catch {
    return null
  }
  for (const projectName of projectNames) {
    const source = await tryProjectDir(join(projectsDir, projectName))
    if (source) return source
  }
  return null
}

/** Entry types that form the transcript chain */
const TRANSCRIPT_ENTRY_TYPES = new Set([
  'user',
  'assistant',
  'attachment',
  'system',
  'progress',
])

function parseSessionBuffer(buffer: Buffer, sessionId: string): ParsedSession {
  const transcript: any[] = []
  const contentReplacements: unknown[] = []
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
      classifyEntry(
        jsonParse(line),
        sessionId,
        transcript,
        contentReplacements,
      )
    } catch {}
  }
  return { transcript, contentReplacements }
}

function classifyEntries(entries: unknown[], sessionId: string): ParsedSession {
  const transcript: any[] = []
  const contentReplacements: unknown[] = []
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue
    classifyEntry(entry, sessionId, transcript, contentReplacements)
  }
  return { transcript, contentReplacements }
}

function classifyEntry(
  entry: any,
  sessionId: string,
  transcript: any[],
  contentReplacements: unknown[],
): void {
  if (TRANSCRIPT_ENTRY_TYPES.has(entry.type) && typeof entry.uuid === 'string') {
    transcript.push(entry)
  } else if (
    entry.type === 'content-replacement' &&
    entry.sessionId === sessionId &&
    Array.isArray(entry.replacements)
  ) {
    contentReplacements.push(...entry.replacements)
  }
}

export async function forkSessionImpl(
  sessionId: string,
  options: ForkOptions = {},
): Promise<{ sessionId: string }> {
  if (!validateUuid(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}`)
  }
  if (options.upToMessageId && !validateUuid(options.upToMessageId)) {
    throw new Error(`Invalid upToMessageId: ${options.upToMessageId}`)
  }
  const source = await findSessionSource(sessionId, options.dir)
  if (!source) {
    throw new Error(
      options.dir
        ? `Session ${sessionId} not found in project directory for ${options.dir}`
        : `Session ${sessionId} not found`,
    )
  }
  const { entries, forkedSessionId } = forkSessionBuffer(
    source.buf,
    sessionId,
    options,
  )
  await writeJsonlEntries(
    join(source.projectDir, `${forkedSessionId}.jsonl`),
    entries,
  )
  return { sessionId: forkedSessionId }
}

function forkSessionBuffer(
  buffer: Buffer,
  sessionId: string,
  options: ForkOptions,
) {
  const parsed = parseSessionBuffer(buffer, sessionId)
  const forked = buildFork(parsed, sessionId, options, () => {
    const length = buffer.length
    const head = buffer.toString(
      'utf-8',
      0,
      Math.min(length, LITE_READ_BUF_SIZE),
    )
    const tail = buffer.toString(
      'utf-8',
      Math.max(0, length - LITE_READ_BUF_SIZE),
    )
    return (
      extractLastJsonStringField(tail, 'customTitle') ||
      extractLastJsonStringField(head, 'customTitle') ||
      extractLastJsonStringField(tail, 'aiTitle') ||
      extractLastJsonStringField(head, 'aiTitle') ||
      extractFirstPromptFromHead(head)
    )
  })
  return forked
}

/** forkSession over entries loaded from a SessionStore */
export function forkSessionEntries(
  entries: unknown[],
  sessionId: string,
  options: ForkOptions,
) {
  const parsed = classifyEntries(entries, sessionId)
  return buildFork(parsed, sessionId, options, () => deriveTitle(entries))
}

function deriveTitle(entries: unknown[]): string | undefined {
  let customTitle: string | undefined
  let aiTitle: string | undefined
  for (const item of entries) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as Record<string, unknown>
    if (typeof entry.customTitle === 'string' && entry.customTitle) {
      customTitle = entry.customTitle
    }
    if (typeof entry.aiTitle === 'string' && entry.aiTitle) {
      aiTitle = entry.aiTitle
    }
  }
  return (
    customTitle ||
    aiTitle ||
    extractFirstPromptFromEntries(entries) ||
    undefined
  )
}

function buildFork(
  parsed: ParsedSession,
  sessionId: string,
  options: ForkOptions,
  getOriginalTitle: () => string | undefined,
): { entries: any[]; forkedSessionId: string } {
  let mainChain = parsed.transcript.filter(entry => !entry.isSidechain)
  if (mainChain.length === 0) {
    throw new Error(`Session ${sessionId} has no messages to fork`)
  }
  if (options.upToMessageId) {
    const index = mainChain.findIndex(
      entry => entry.uuid === options.upToMessageId,
    )
    if (index === -1) {
      throw new Error(
        `Message ${options.upToMessageId} not found in session ${sessionId}`,
      )
    }
    mainChain = mainChain.slice(0, index + 1)
  }
  const uuidMap = new Map<string, string>()
  for (const entry of mainChain) uuidMap.set(entry.uuid, randomUUID())
  const messages = mainChain.filter(entry => entry.type !== 'progress')
  if (messages.length === 0) {
    throw new Error(`Session ${sessionId} has no messages to fork`)
  }
  const byUuid = new Map<string, any>()
  for (const entry of mainChain) byUuid.set(entry.uuid, entry)

  const forkedSessionId = randomUUID()
  const now = new Date().toISOString()
  const entries: any[] = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    const uuid = uuidMap.get(message.uuid)
    // Progress entries are dropped, so parent links skip over them
    let parentUuid: string | null = null
    let ancestorUuid = message.parentUuid
    while (ancestorUuid) {
      const ancestor = byUuid.get(ancestorUuid)
      if (!ancestor) break
      if (ancestor.type !== 'progress') {
        parentUuid = uuidMap.get(ancestorUuid) ?? null
        break
      }
      ancestorUuid = ancestor.parentUuid
    }
    const timestamp = i === messages.length - 1 ? now : message.timestamp
    const logicalParentUuid =
      message.logicalParentUuid == null
        ? message.logicalParentUuid
        : (uuidMap.get(message.logicalParentUuid) ?? null)
    const forked = {
      ...message,
      uuid,
      parentUuid,
      logicalParentUuid,
      sessionId: forkedSessionId,
      timestamp,
      isSidechain: false,
      teamName: undefined,
      agentName: undefined,
      sessionKind: undefined,
      slug: undefined,
      sourceToolAssistantUUID: undefined,
      forkedFrom: {
        sessionId,
        messageUuid: message.uuid,
      },
    }
    entries.push(forked)
  }
  if (parsed.contentReplacements.length > 0) {
    entries.push({
      type: 'content-replacement',
      sessionId: forkedSessionId,
      replacements: parsed.contentReplacements,
      uuid: randomUUID(),
      timestamp: now,
    })
  }
  let title = options.title?.trim()
  if (!title) title = `${getOriginalTitle() || 'Forked session'} (fork)`
  entries.push({
    type: 'custom-title',
    sessionId: forkedSessionId,
    customTitle: title,
    uuid: randomUUID(),
    timestamp: now,
  })
  return { entries, forkedSessionId }
}
