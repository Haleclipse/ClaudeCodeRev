// Follows what an exec job prints and writes its state: working while output
// arrives, blocked when the last line stays unfinished, idle otherwise.
import { stripAnsi } from '../ink/stripAnsi.js'
import { type JobState, readJobState, writeJobState } from '../jobs/state.js'
import { logError } from '../utils/log.js'
import { redact } from '../utils/redact.js'

/** How often the state is looked at; output within this long counts as work. */
const STATUS_INTERVAL_MS = 2000
/** The most of the last line written to the job's `detail`. */
const DETAIL_CHARS = 120
/** A cursor move to the left. */
const CURSOR_BACK_RE = /\x1b\[\d*D/g

export type ExecTracker = {
  /** Take output of the PTY. */
  feed(chunk: string): void
  /** Stop the timer; nothing is written after this. */
  dispose(): void
  /** The latest line with text, redacted and cut short. */
  readonly lastLine: string
}

export function createExecTracker(jobDir: string): ExecTracker {
  let pending = '',
    lastText = '',
    atLineStart = true,
    lastOutputAt = 0,
    written = '',
    disposed = false

  function report(state: string, tempo: JobState['tempo']): void {
    const detail = redact(lastText).slice(0, DETAIL_CHARS),
      key = `${state}|${tempo}|${detail}`
    if (key === written) return
    written = key
    readJobState(jobDir)
      .then(record =>
        record && !disposed
          ? writeJobState(jobDir, {
              ...record,
              state,
              tempo,
              detail,
              updatedAt: new Date().toISOString(),
            })
          : undefined,
      )
      .catch(logError)
  }

  const timer = setInterval(() => {
    if (lastOutputAt === 0) return
    if (Date.now() - lastOutputAt < STATUS_INTERVAL_MS) {
      report('working', 'active')
    } else if (!atLineStart && lastText) {
      report('blocked', 'blocked')
    } else {
      report('working', 'idle')
    }
  }, STATUS_INTERVAL_MS)
  timer.unref()

  return {
    feed(chunk) {
      const text = stripAnsi(chunk.replace(CURSOR_BACK_RE, '\0'))
        .replace(/\r\n?/g, '\n')
        .replace(/\0+$/, '')
        .replace(/\0/g, '\n')
      if (!text) return
      lastOutputAt = Date.now()
      pending += text
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      atLineStart = pending === ''
      const unfinished = pending.trim()
      lastText =
        unfinished ||
        lines.findLast(line => line.trim())?.trim() ||
        lastText
      if (pending.length > DETAIL_CHARS * 2) {
        pending = pending.slice(-DETAIL_CHARS)
      }
      if (written.startsWith('blocked|')) report('working', 'active')
    },
    dispose() {
      disposed = true
      clearInterval(timer)
    },
    get lastLine() {
      return redact(lastText).slice(0, DETAIL_CHARS)
    },
  }
}
