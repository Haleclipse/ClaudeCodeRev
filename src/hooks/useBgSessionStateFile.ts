import type { UUID } from 'crypto'
import { type FSWatcher, watch } from 'fs'
import { useEffect } from 'react'
import { getIsRemoteMode, getSessionId } from '../bootstrap/state.js'
import { getJobDir, readJobState } from '../jobs/state.js'
import { updateSessionName } from '../utils/concurrentSessions.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import {
  cacheSessionTitle,
  getCurrentSessionAgentName,
  saveAgentName,
  saveAiGeneratedTitle,
  saveCustomTitle,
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
    const sessionId = getSessionId() as UUID
    const jobDir = getJobDir(sessionId.slice(0, 8))
    let watcher: FSWatcher | undefined
    const syncName = async () => {
      const state = await readJobState(jobDir)
      if (!state || state.sessionId !== sessionId || !state.name) return
      if (state.name === getCurrentSessionAgentName()) return
      const source = state.nameSource ?? 'auto'
      void saveAgentName(sessionId, state.name, undefined, source)
      if (source === 'user') {
        void saveCustomTitle(sessionId, state.name)
        onRename?.(state.name)
      } else {
        cacheSessionTitle(state.name)
        saveAiGeneratedTitle(sessionId, state.name)
      }
    }
    try {
      watcher = watch(jobDir, (_event, filename) => {
        if (filename && filename !== 'state.json') return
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
      const sessionId = getSessionId() as UUID
      void saveAgentName(sessionId, name, undefined, 'user')
      void saveCustomTitle(sessionId, name, undefined, 'user')
      void updateSessionName(name)
      onRename?.(name)
    })
    return () => setUnusedSlot(null)
  }, [onRename])
}
