/**
 * Watches the terminal's background color for the 'auto' theme setting.
 *
 * Queries OSC 11 once on start (skipped once a query has gone unanswered),
 * then again each time the terminal reports a dark/light switch (DEC private
 * mode 2031, see ink/terminal-theme.ts). Under the daemon
 * (CLAUDE_BG_BACKEND=daemon) there is no query on start; the terminal is
 * queried each time it gains focus instead.
 */

import {
  getTerminalFocusState,
  subscribeTerminalFocus,
} from '../ink/terminal-focus-state.js'
import { oscColor, type TerminalQuerier } from '../ink/terminal-querier.js'
import { subscribeTerminalThemeChange } from '../ink/terminal-theme.js'
import { OSC, wrapForMultiplexer } from '../ink/termio/osc.js'
import { logForDebugging } from './debug.js'
import { isTmuxControlMode } from './fullscreen.js'
import { sleep } from './sleep.js'
import {
  setCachedSystemTheme,
  themeFromOscColor,
  type SystemTheme,
} from './systemTheme.js'

const DEFAULT_MUX_TIMEOUT_MS = 2000

// Whether the last OSC 11 query got a reply.
let initialProbeAnswered: boolean | undefined

export function _resetInitialProbeForTesting(): void {
  initialProbeAnswered = undefined
}

/**
 * Start watching the terminal theme. `setSystemTheme` is called whenever the
 * detected theme changes. Returns a cleanup function.
 *
 * Inside tmux or screen the query is first sent wrapped for DCS passthrough;
 * if no reply arrives within `muxTimeoutMs` it is sent again bare.
 */
export function watchSystemTheme(
  querier: TerminalQuerier,
  setSystemTheme: (theme: SystemTheme) => void,
  opts?: { muxTimeoutMs?: number },
): () => void {
  let current: SystemTheme | undefined
  let disposed = false
  let inFlight = false
  const muxTimeoutMs = opts?.muxTimeoutMs ?? DEFAULT_MUX_TIMEOUT_MS
  const inMultiplexer =
    Boolean(process.env.TMUX || process.env.STY) && !isTmuxControlMode()

  async function check(): Promise<void> {
    if (inFlight) return
    inFlight = true
    try {
      const bareQuery = oscColor(OSC.SET_BG_COLOR)
      const query = inMultiplexer
        ? { ...bareQuery, request: wrapForMultiplexer(bareQuery.request) }
        : bareQuery
      let response
      let via = inMultiplexer ? 'dcs' : 'direct'
      if (inMultiplexer) {
        response = await Promise.race([
          querier.send(query),
          sleep(muxTimeoutMs, undefined, { unref: true }).then(() => {
            return undefined
          }),
        ])
        if (!response) {
          if (disposed) {
            querier.cancel(query)
          } else {
            void querier.flush()
            via = 'mux-bare'
            ;[response] = await Promise.all([
              querier.send(bareQuery),
              querier.flush(),
            ])
          }
        }
      } else {
        ;[response] = await Promise.all([querier.send(query), querier.flush()])
      }
      if (disposed) return
      if (!response) {
        logForDebugging(
          `systemTheme: OSC 11 query (via=${via}) got no response`,
          { level: 'debug' },
        )
        initialProbeAnswered = false
        return
      }
      initialProbeAnswered = true
      const detected = themeFromOscColor(response.data)
      logForDebugging(
        `systemTheme: OSC 11 response=${response.data} detected=${detected} via=${via}`,
        { level: 'debug' },
      )
      if (detected === undefined || detected === current) return
      current = detected
      setCachedSystemTheme(detected)
      setSystemTheme(detected)
    } finally {
      inFlight = false
    }
  }

  const daemonHosted = process.env.CLAUDE_BG_BACKEND === 'daemon'
  if (initialProbeAnswered !== false && !daemonHosted) void check()
  const unsubscribe = subscribeTerminalThemeChange(() => void check())
  const unsubscribeFocus = daemonHosted
    ? subscribeTerminalFocus(() => {
        if (getTerminalFocusState() === 'focused') void check()
      })
    : undefined
  return () => {
    disposed = true
    unsubscribe()
    unsubscribeFocus?.()
  }
}
