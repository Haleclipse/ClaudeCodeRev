/**
 * Batches the transcript entries the subprocess mirrors back
 * (`--session-mirror`) and appends them to the SessionStore.
 */

import { logForDebugging } from '../utils/debug.js'
import { toError } from '../utils/errors.js'
import { sleep, withTimeout } from '../utils/sleep.js'
import { jsonStringify } from '../utils/slowOperations.js'

export const MAX_PENDING_ENTRIES = 500
export const MAX_PENDING_BYTES = 1048576
const APPEND_BACKOFF_MS = [200, 800]

type MirrorBatch = {
  filePath: string
  entries: any[]
  bytes: number
}

export class TranscriptMirrorBatcher {
  private send: (filePath: string, entries: any[]) => Promise<void>
  private sendTimeoutMs: number
  private onError?: (filePath: string, error: Error) => void
  private maxPendingEntries: number
  private maxPendingBytes: number
  private backoffMs: number[]
  private pending: MirrorBatch[] = []
  private pendingEntries = 0
  private pendingBytes = 0
  private flushPromise: Promise<void> | null = null

  constructor(
    send: (filePath: string, entries: any[]) => Promise<void>,
    sendTimeoutMs = 60000,
    onError?: (filePath: string, error: Error) => void,
    maxPendingEntries = MAX_PENDING_ENTRIES,
    maxPendingBytes = MAX_PENDING_BYTES,
    backoffMs = APPEND_BACKOFF_MS,
  ) {
    this.send = send
    this.sendTimeoutMs = sendTimeoutMs
    this.onError = onError
    this.maxPendingEntries = maxPendingEntries
    this.maxPendingBytes = maxPendingBytes
    this.backoffMs = backoffMs
  }

  /** Queue entries; drains early once the entry or byte limit is exceeded */
  enqueue(filePath: string, entries: any[]): void {
    const bytes = jsonStringify(entries).length
    this.pending.push({ filePath, entries, bytes })
    this.pendingEntries += entries.length
    this.pendingBytes += bytes
    if (
      this.pendingEntries > this.maxPendingEntries ||
      this.pendingBytes > this.maxPendingBytes
    ) {
      this.flushPromise = this.drain()
      this.flushPromise.catch(() => {})
    }
  }

  async flush(): Promise<void> {
    const drained = this.drain()
    this.flushPromise = drained
    await drained
    if (this.flushPromise === drained) this.flushPromise = null
  }

  private async drain(): Promise<void> {
    // Batches reach the store in order: wait for the drain already running
    const previous = this.flushPromise
    const batches = this.pending.splice(0)
    this.pendingEntries = 0
    this.pendingBytes = 0
    if (previous) await previous
    if (batches.length === 0) return
    await this.doFlush(batches)
  }

  private async doFlush(batches: MirrorBatch[]): Promise<void> {
    const entriesByFile = new Map<string, any[]>()
    for (const batch of batches) {
      const entries = entriesByFile.get(batch.filePath)
      if (entries) entries.push(...batch.entries)
      else entriesByFile.set(batch.filePath, batch.entries.slice())
    }
    const maxAttempts = this.backoffMs.length + 1
    for (const [filePath, entries] of entriesByFile) {
      const timeoutMessage = `SessionStore.append() timed out after ${this.sendTimeoutMs}ms for ${filePath}`
      let error: Error | undefined
      let attempt = 1
      for (; attempt <= maxAttempts; attempt++) {
        try {
          await withTimeout(
            this.send(filePath, entries),
            this.sendTimeoutMs,
            timeoutMessage,
          )
          error = undefined
          break
        } catch (caught) {
          error = toError(caught)
          // The call that timed out may still land, so it is not retried
          if (error.message === timeoutMessage) break
          const delay = this.backoffMs[attempt - 1]
          if (delay === undefined) break
          await sleep(delay)
        }
      }
      if (error) {
        logForDebugging(
          `[TranscriptMirrorBatcher] flush failed for ${filePath} after ${attempt} attempt(s): ${error}`,
          { level: 'error' },
        )
        try {
          this.onError?.(filePath, error)
        } catch (callbackError) {
          logForDebugging(
            `[TranscriptMirrorBatcher] onError callback threw: ${callbackError}`,
            { level: 'error' },
          )
        }
      }
    }
  }
}
