import { type FSWatcher, watch } from 'fs'
import { useEffect, useState } from 'react'
import { getIsRemoteMode } from '../bootstrap/state.js'
import { getJobDir, getJobShortId, readJobState } from '../jobs/state.js'
import { isBgSession } from '../utils/concurrentSessions.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'

export type BgSessionPr = { number: number; url: string }

/**
 * The pull request recorded in this background session's job state (the first
 * of its children that is not a frame link), re-read when state.json changes.
 * Null in other sessions and in remote mode.
 */
export function useBgSessionPr(): BgSessionPr | null {
  const [pr, setPr] = useState<BgSessionPr | null>(null)
  useEffect(() => {
    if (!isBgSession() || getIsRemoteMode()) return
    const jobDir = getJobDir(getJobShortId())
    let watcher: FSWatcher | undefined
    const refresh = async () => {
      const state = await readJobState(jobDir)
      const child = state?.children?.find(c => c.kind !== 'frame'),
        number = child ? Number(child.id) : NaN
      if (!child || !Number.isFinite(number)) return
      setPr(current =>
        current?.number === number && current.url === child.href
          ? current
          : { number, url: child.href },
      )
    }
    try {
      watcher = watch(jobDir, (_event, filename) => {
        // state.json is replaced through state.json.tmp.* files
        if (filename && !filename.startsWith('state.json')) return
        void refresh()
      })
      watcher.on('error', error =>
        logForDebugging(
          `[useBgSessionPr] watcher error: ${errorMessage(error)}`,
          { level: 'warn' },
        ),
      )
      watcher.unref()
    } catch (error) {
      logForDebugging(`[useBgSessionPr] watch skipped: ${errorMessage(error)}`)
    }
    void refresh()
    return () => watcher?.close()
  }, [])
  return pr
}
