import type {
  SessionKey,
  SessionStore,
  SessionStoreEntry,
  SessionSummaryEntry,
} from '@anthropic-ai/claude-agent-sdk'
import { foldSessionSummary } from './sessionSummary.js'

/**
 * SessionStore kept in process memory, keyed by
 * projectKey/sessionId[/subpath].
 */
export class InMemorySessionStore implements SessionStore {
  private store = new Map<string, SessionStoreEntry[]>()
  private mtimes = new Map<string, number>()
  private summaries = new Map<string, SessionSummaryEntry>()
  private lastMtime = 0

  private keyToString(key: SessionKey): string {
    const parts = [key.projectKey, key.sessionId]
    if (key.subpath) parts.push(key.subpath)
    return parts.join('/')
  }

  async append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    const storeKey = this.keyToString(key)
    const stored = this.store.get(storeKey) ?? []
    stored.push(...entries)
    this.store.set(storeKey, stored)
    // Strictly increasing even when appends land in the same millisecond
    const mtime = Math.max(Date.now(), this.lastMtime + 1)
    this.lastMtime = mtime
    this.mtimes.set(storeKey, mtime)
    // Summaries only cover main transcripts
    if (key.subpath === undefined) {
      const summaryKey = `${key.projectKey}/${key.sessionId}`
      const summary = foldSessionSummary(
        this.summaries.get(summaryKey),
        key,
        entries,
        { mtime },
      )
      this.summaries.set(summaryKey, summary)
    }
  }

  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    const storeKey = this.keyToString(key)
    return this.store.get(storeKey) ?? null
  }

  async listSessions(
    projectKey: string,
  ): Promise<Array<{ sessionId: string; mtime: number }>> {
    const sessions: Array<{ sessionId: string; mtime: number }> = []
    const prefix = projectKey + '/'
    for (const [storeKey] of this.store) {
      if (storeKey.startsWith(prefix)) {
        const sessionId = storeKey.slice(prefix.length)
        // Subagent keys are not sessions
        if (!sessionId.includes('/')) {
          sessions.push({ sessionId, mtime: this.mtimes.get(storeKey) ?? 0 })
        }
      }
    }
    return sessions
  }

  async listSessionSummaries(
    projectKey: string,
  ): Promise<SessionSummaryEntry[]> {
    const summaries: SessionSummaryEntry[] = []
    const prefix = projectKey + '/'
    for (const [storeKey, summary] of this.summaries) {
      if (storeKey.startsWith(prefix)) summaries.push(summary)
    }
    return summaries
  }

  async delete(key: SessionKey): Promise<void> {
    const storeKey = this.keyToString(key)
    this.store.delete(storeKey)
    this.mtimes.delete(storeKey)
    // Deleting a main transcript takes its summary and subkeys with it
    if (key.subpath === undefined) {
      this.summaries.delete(`${key.projectKey}/${key.sessionId}`)
      const prefix = `${key.projectKey}/${key.sessionId}/`
      for (const childKey of this.store.keys()) {
        if (childKey.startsWith(prefix)) {
          this.store.delete(childKey)
          this.mtimes.delete(childKey)
        }
      }
    }
  }

  async listSubkeys(key: {
    projectKey: string
    sessionId: string
  }): Promise<string[]> {
    const prefix = `${key.projectKey}/${key.sessionId}/`
    const subkeys: string[] = []
    for (const storeKey of this.store.keys()) {
      if (storeKey.startsWith(prefix)) {
        subkeys.push(storeKey.slice(prefix.length))
      }
    }
    return subkeys
  }

  getEntries(key: SessionKey): SessionStoreEntry[] {
    return this.store.get(this.keyToString(key)) ?? []
  }

  get size(): number {
    let count = 0
    for (const storeKey of this.store.keys()) {
      const slash = storeKey.indexOf('/')
      if (slash !== -1 && !storeKey.slice(slash + 1).includes('/')) count++
    }
    return count
  }

  clear(): void {
    this.store.clear()
    this.mtimes.clear()
    this.summaries.clear()
  }
}
