/**
 * The transcripts that a /feedback report can carry: the tail of this
 * session's JSONL and, for the longer scopes, the other sessions of the same
 * project directory.
 */

import { readdir, stat } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { tailFile } from '../utils/fsOperations.js'

/** How much session history a feedback report includes */
export type FeedbackScope = 'session' | 'day' | 'week'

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
