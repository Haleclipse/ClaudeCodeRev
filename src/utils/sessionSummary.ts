/**
 * Incrementally maintained session summaries for SessionStore adapters: fold
 * transcript entries into a summary as they are appended, and turn a summary
 * into the session info returned by listSessions.
 */

import type {
  SDKSessionInfo,
  SessionKey,
  SessionStoreEntry,
  SessionSummaryEntry,
} from '@anthropic-ai/claude-agent-sdk'
import { extractFirstPromptFromEntry } from './firstPrompt.js'

/** Entry fields copied into the summary data; the latest value wins. */
const SUMMARY_FIELDS = {
  customTitle: 'customTitle',
  aiTitle: 'aiTitle',
  lastPrompt: 'lastPrompt',
  summary: 'summaryHint',
  gitBranch: 'gitBranch',
}

/**
 * Fold a batch of appended entries into the previous summary of a session.
 * `isSidechain`, `createdAt` and `cwd` keep the first value seen, the first
 * prompt locks once found, titles and the tag follow the latest entry.
 */
export function foldSessionSummary(
  prev: SessionSummaryEntry | undefined,
  key: SessionKey,
  entries: SessionStoreEntry[],
  options?: { mtime?: number },
): SessionSummaryEntry {
  const mtime = options?.mtime ?? prev?.mtime ?? 0
  const summary: SessionSummaryEntry =
    prev !== undefined
      ? { sessionId: prev.sessionId, mtime, data: { ...prev.data } }
      : { sessionId: key.sessionId, mtime, data: {} }
  const data = summary.data
  for (const entry of entries) {
    const timestamp = parseTimestamp(entry.timestamp)
    if (data.isSidechain === undefined) {
      data.isSidechain = entry.isSidechain === true
    }
    if (data.createdAt === undefined && timestamp !== undefined) {
      data.createdAt = timestamp
    }
    if (data.cwd === undefined) {
      const cwd = entry.cwd
      if (typeof cwd === 'string' && cwd) data.cwd = cwd
    }
    updateFirstPrompt(data, entry)
    for (const [entryKey, dataKey] of Object.entries(SUMMARY_FIELDS)) {
      const value = entry[entryKey]
      if (typeof value === 'string') data[dataKey] = value
    }
    if (entry.type === 'tag') {
      const tag = entry.tag
      if (typeof tag === 'string' && tag) data.tag = tag
      else delete data.tag
    }
  }
  return summary
}

/**
 * Session info for a summary, or null for sidechain sessions and sessions
 * with nothing to show.
 */
export function summaryEntryToInfo(
  summary: SessionSummaryEntry,
  projectPath?: string,
): SDKSessionInfo | null {
  const data = summary.data
  if (data.isSidechain === true) return null
  const firstPrompt =
    stringOrUndefined(
      data.firstPromptLocked === true
        ? data.firstPrompt
        : data.commandFallback,
    ) || undefined
  const customTitle =
    stringOrUndefined(data.customTitle) ||
    stringOrUndefined(data.aiTitle) ||
    undefined
  const title =
    customTitle ||
    stringOrUndefined(data.lastPrompt) ||
    stringOrUndefined(data.summaryHint) ||
    firstPrompt
  if (!title) return null
  return {
    sessionId: summary.sessionId,
    summary: title,
    lastModified: summary.mtime,
    fileSize: undefined,
    customTitle,
    firstPrompt,
    gitBranch: stringOrUndefined(data.gitBranch) || undefined,
    cwd: stringOrUndefined(data.cwd) || projectPath || undefined,
    tag: stringOrUndefined(data.tag) || undefined,
    createdAt: numberOrUndefined(data.createdAt),
  }
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? undefined : parsed
}

function updateFirstPrompt(
  data: Record<string, unknown>,
  entry: SessionStoreEntry,
): void {
  if (data.firstPromptLocked) return
  const state = {
    commandFallback: (data.commandFallback ?? '') as string,
  }
  const prompt = extractFirstPromptFromEntry(entry, state)
  if (state.commandFallback && !data.commandFallback) {
    data.commandFallback = state.commandFallback
  }
  if (prompt !== undefined) {
    data.firstPrompt = prompt
    data.firstPromptLocked = true
  }
}
