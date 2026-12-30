import type { AppState } from '../state/AppStateStore.js'

/** Session settings a tool or command can change. */
export type FlagSettingsPatch = {
  cacheBreakerPhrase?: string | null
  autoCompactWindow?: number | null
  briefTranscript?: boolean
  isBriefOnly?: boolean
  fastMode?: boolean
  model?: string | null
}

/**
 * Writes the settings named in `flags` into the app state; a setting that keeps
 * its value leaves the state object as it is. A null cacheBreakerPhrase or
 * autoCompactWindow clears it, and `model` sets the model of this session.
 */
export function applyFlagSettings(
  flags: FlagSettingsPatch,
  setAppState: (updater: (prev: AppState) => AppState) => void,
): void {
  setAppState(prev => {
    let next = prev
    if ('cacheBreakerPhrase' in flags) {
      const value = flags.cacheBreakerPhrase
      const cacheBreakerPhrase = value == null ? undefined : String(value)
      if (next.cacheBreakerPhrase !== cacheBreakerPhrase) {
        next = { ...next, cacheBreakerPhrase }
      }
    }
    if ('autoCompactWindow' in flags) {
      const value = flags.autoCompactWindow
      const autoCompactWindow = value == null ? undefined : Number(value)
      if (next.autoCompactWindow !== autoCompactWindow) {
        next = { ...next, autoCompactWindow }
      }
    }
    if ('briefTranscript' in flags) {
      const briefTranscript = Boolean(flags.briefTranscript)
      if (next.briefTranscript !== briefTranscript) {
        next = { ...next, briefTranscript }
      }
    }
    if ('isBriefOnly' in flags) {
      const isBriefOnly = Boolean(flags.isBriefOnly)
      if (next.isBriefOnly !== isBriefOnly) {
        next = { ...next, isBriefOnly }
      }
    }
    if ('fastMode' in flags) {
      const fastMode = Boolean(flags.fastMode)
      if (next.fastMode !== fastMode) {
        next = { ...next, fastMode }
      }
    }
    if ('model' in flags) {
      const value = flags.model
      const mainLoopModelForSession = value == null ? null : String(value)
      if (next.mainLoopModelForSession !== mainLoopModelForSession) {
        next = { ...next, mainLoopModelForSession }
      }
      if (next.mainLoopModel !== mainLoopModelForSession) {
        next = { ...next, mainLoopModel: mainLoopModelForSession }
      }
    }
    return next
  })
}
