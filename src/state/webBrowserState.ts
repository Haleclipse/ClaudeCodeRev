import type { AppState } from './AppStateStore.js'

/** WebBrowser tool (codename bagel) panel state kept in AppState.webBrowser. */
export type WebBrowserState = {
  view: unknown
  logs: unknown[]
  unreadErrors: number
  unreadWarnings: number
  cleanupRegistered: boolean
}

/** The AppState fields setWebBrowserSlice reads and writes. */
export type WebBrowserSlice = {
  webBrowser: AppState['webBrowser']
  bagelActive: AppState['bagelActive']
  bagelUrl: AppState['bagelUrl']
  bagelPanelVisible: AppState['bagelPanelVisible']
}

type SetAppState = (f: (prev: AppState) => AppState) => void

export function getDefaultWebBrowserState(): WebBrowserState {
  return {
    view: undefined,
    logs: [],
    unreadErrors: 0,
    unreadWarnings: 0,
    cleanupRegistered: false,
  }
}

/**
 * Setter scoped to the WebBrowser slice of AppState, carried on
 * ToolUseContext.setWebBrowserSlice. Returning the same slice is a no-op.
 */
export function makeSetWebBrowserSlice(
  setAppState: SetAppState,
): (f: (prev: WebBrowserSlice) => WebBrowserSlice) => void {
  return updater =>
    setAppState(prev => {
      const slice: WebBrowserSlice = {
        webBrowser: prev.webBrowser,
        bagelActive: prev.bagelActive,
        bagelUrl: prev.bagelUrl,
        bagelPanelVisible: prev.bagelPanelVisible,
      }
      const next = updater(slice)
      if (next === slice) return prev
      return { ...prev, ...next }
    })
}
