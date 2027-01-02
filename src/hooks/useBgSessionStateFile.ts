import { type FSWatcher, watch } from 'fs'
import { useEffect } from 'react'
import { getIsRemoteMode, getSessionId } from '../bootstrap/state.js'
import { applySessionName } from '../commands/rename/applySessionName.js'
import { getJobDir, getJobShortId, readJobState } from '../jobs/state.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import {
  getCurrentSessionAgentName,
  getCurrentSessionTitle,
} from '../utils/sessionStorage.js'
import { setUnusedSlot } from '../utils/unusedSlot.js'

/**
 * Takes over a new name written to this session's background job
 * (jobs/<id>/state.json) as the agent name. A name the user gave also becomes
 * the session title; a generated one only the generated title.
 */
export function useBgSessionStateFile(
  onRename?: (name: string) => void,
): void {
  useEffect(() => {
    if (getIsRemoteMode()) return
    const jobDir = getJobDir(getJobShortId())
    let watcher: FSWatcher | undefined
    const syncName = async () => {
      const state = await readJobState(jobDir)
      if (!state || !state.name) return
      if (
        state.name === getCurrentSessionAgentName() ||
        state.name === getCurrentSessionTitle(getSessionId())
      )
        return
      const source = state.nameSource ?? 'auto'
      void applySessionName(state.name, source)
      if (source === 'user') onRename?.(state.name)
    }
    try {
      watcher = watch(jobDir, (_event, filename) => {
        // state.json is replaced through state.json.tmp.* files
        if (filename && !filename.startsWith('state.json')) return
        void syncName()
      })
      watcher.on('error', error =>
        logForDebugging(
          `[jobStateNameSync] watcher error: ${errorMessage(error)}`,
          { level: 'warn' },
        ),
      )
      watcher.unref()
    } catch (error) {
      logForDebugging(`[jobStateNameSync] watch skipped: ${error}`)
      return
    }
    void syncName()
    return () => watcher?.close()
  }, [onRename])

  // The registered callback has no visible reader
  useEffect(() => {
    if (getIsRemoteMode()) return
    setUnusedSlot((name: string) => {
      if (!name || name === getCurrentSessionAgentName()) return
      void applySessionName(name, 'user')
      onRename?.(name)
    })
    return () => setUnusedSlot(null)
  }, [onRename])
}
