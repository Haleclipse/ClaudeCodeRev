/**
 * What a /feedback report gathers about the session: the tail of this
 * session's JSONL, for the longer scopes the other sessions of the same project
 * directory, subagent transcripts, git state and terminal details.
 */

import { readdir, stat } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { getOriginalCwd } from '../bootstrap/state.js'
import { SYNTHETIC_MODEL } from '../constants/messages.js'
import type { AssistantMessage, Message } from '../types/message.js'
import { env } from '../utils/env.js'
import { tailFile } from '../utils/fsOperations.js'
import { getHead, getIsGit } from '../utils/git.js'
import {
  extractTeammateTranscriptsFromTasks,
  getTranscriptPath,
} from '../utils/sessionPaths.js'

/** How much session history a feedback report includes */
export type FeedbackScope = 'session' | 'day' | 'week'

export type BackgroundTasks = {
  [taskId: string]: {
    type: string
    identity?: { agentId: string }
    messages?: Message[]
  }
}

// How far back the other sessions of each scope were modified
const SCOPE_WINDOW_MS = {
  day: 86_400_000,
  week: 604_800_000,
}
// Cap on the other sessions of a report, all of them together
const MAX_RECENT_SESSION_BYTES = 1024 * 1024

export async function collectSessionTranscripts({
  transcriptPath,
  scope = 'session',
  maxRawTranscriptBytes,
}: {
  transcriptPath: string
  scope?: FeedbackScope
  maxRawTranscriptBytes?: number
}): Promise<{
  rawTranscriptJsonl: string | null
  recentSessionTranscripts?: Record<string, string>
}> {
  const [rawTranscriptJsonl, recentSessionTranscripts] = await Promise.all([
    loadRawTranscriptJsonl(transcriptPath, maxRawTranscriptBytes),
    loadRecentSessionTranscripts(transcriptPath, scope),
  ])
  return { rawTranscriptJsonl, recentSessionTranscripts }
}

// Everything a report gathers from disk and the environment: the transcripts,
// git state, terminal details and the ids of the latest reply
export async function collectFeedbackContext({
  messages,
  backgroundTasks = {},
  diskSubagentTranscripts,
  scope = 'session',
  maxRawTranscriptBytes,
}: {
  messages: Message[]
  backgroundTasks?: BackgroundTasks
  diskSubagentTranscripts: Promise<{ [agentId: string]: Message[] }>
  scope?: FeedbackScope
  maxRawTranscriptBytes?: number
}) {
  const transcriptPath = getTranscriptPath()
  const [diskTranscripts, sessionTranscripts, isGit, head] = await Promise.all([
    diskSubagentTranscripts,
    collectSessionTranscripts({
      transcriptPath,
      scope,
      maxRawTranscriptBytes,
    }),
    getIsGit(),
    getHead(),
  ])
  const teammateTranscripts =
    extractTeammateTranscriptsFromTasks(backgroundTasks)
  const subagentTranscripts = { ...diskTranscripts, ...teammateTranscripts }
  const teammateIds = new Set(Object.keys(teammateTranscripts))
  // The IDs of the latest reply that came from the model
  const lastAssistantMessage = messages.findLast(
    (message): message is AssistantMessage =>
      message.type === 'assistant' && message.message.model !== SYNTHETIC_MODEL,
  )

  return {
    transcriptPath,
    rawTranscriptJsonl: sessionTranscripts.rawTranscriptJsonl,
    recentSessionTranscripts: sessionTranscripts.recentSessionTranscripts,
    subagentTranscripts,
    teammateIds,
    isGit,
    commitSha: head || null,
    workingDirectory: getOriginalCwd(),
    platform: env.platform,
    terminal: env.terminal,
    version: MACRO.VERSION,
    latestAssistantMessageId: lastAssistantMessage?.requestId ?? null,
    latestAssistantAPIMessageId: lastAssistantMessage?.message.id ?? null,
  }
}

// The end of this session's transcript; null without a byte budget
async function loadRawTranscriptJsonl(
  transcriptPath: string,
  maxBytes: number | undefined,
): Promise<string | null> {
  if (maxBytes === undefined) return null
  try {
    const { content, bytesRead, bytesTotal } = await tailFile(
      transcriptPath,
      maxBytes,
    )
    if (bytesRead < bytesTotal) {
      // Truncated: drop the partial first line
      const newlineIndex = content.indexOf('\n')
      return newlineIndex >= 0 ? content.slice(newlineIndex + 1) : null
    }
    return content
  } catch {
    return null
  }
}

// The other transcripts next to this one that were modified within the scope's
// window, newest first and whole files only, keyed by session id
async function loadRecentSessionTranscripts(
  transcriptPath: string,
  scope: FeedbackScope,
): Promise<Record<string, string> | undefined> {
  if (scope === 'session') return
  const projectDir = dirname(transcriptPath)
  const currentFile = basename(transcriptPath)
  const cutoff = Date.now() - SCOPE_WINDOW_MS[scope]
  let entries: string[]
  try {
    entries = await readdir(projectDir)
  } catch {
    return
  }
  const candidates: {
    path: string
    sessionId: string
    mtimeMs: number
    size: number
  }[] = []
  await Promise.all(
    entries
      .filter(entry => entry.endsWith('.jsonl') && entry !== currentFile)
      .map(async entry => {
        const path = join(projectDir, entry)
        try {
          const stats = await stat(path)
          if (stats.isFile() && stats.mtimeMs >= cutoff) {
            candidates.push({
              path,
              sessionId: entry.slice(0, -6),
              mtimeMs: stats.mtimeMs,
              size: stats.size,
            })
          }
        } catch {
          // The file may be gone by now
        }
      }),
  )
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const transcripts: Record<string, string> = {}
  let totalBytes = 0
  for (const candidate of candidates) {
    if (
      candidate.size === 0 ||
      totalBytes + candidate.size > MAX_RECENT_SESSION_BYTES
    ) {
      continue
    }
    try {
      const { content, bytesRead, bytesTotal } = await tailFile(
        candidate.path,
        MAX_RECENT_SESSION_BYTES,
      )
      if (!content || bytesRead < bytesTotal) continue
      transcripts[candidate.sessionId] = content
      totalBytes += candidate.size
    } catch {
      // Skip a file that cannot be read
    }
  }
  return Object.keys(transcripts).length > 0 ? transcripts : undefined
}
