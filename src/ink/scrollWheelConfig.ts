import { getAttacherCaps } from '../bootstrap/state.js'
import { JETBRAINS_IDES } from '../utils/env.js'
import { terminalCapabilities } from '../utils/terminalCapabilities.js'
import { getXtversionName, isXtermJs } from './terminal.js'

/** Wheel scrolling parameters derived from the terminal. Read by the scroll
 *  keybindings (accel curve) and by the renderer (drain algorithm), so the two
 *  agree on terminal detection. */
export type ScrollWheelConfig = {
  useDecayCurve: boolean
  useAdaptiveDrain: boolean
  base: number
  xtermJs: boolean
  wheelFlood: boolean
  jediTerm: boolean
  termProgram: string
  termProgramVersion: string
  xtversion: string
  wtSession: boolean
  scrollSpeedEnv: string
  platform: NodeJS.Platform
}

let cachedConfig: ScrollWheelConfig | undefined

/** Cached until the XTVERSION name, the wheel-flood verdict or the JetBrains
 *  verdict changes: the probe reply arrives asynchronously, and a background
 *  session follows the terminal of the client attached to it. Windows Terminal
 *  (WT_SESSION) gets the decay curve as xterm.js does. Wheel-flood terminals
 *  get neither the curve nor the adaptive drain. */
export function getScrollWheelConfig(): ScrollWheelConfig {
  const xtversion = getXtversionName()
  const attacherCaps = getAttacherCaps()
  const wheelFlood = attacherCaps?.wheelFlood ?? isWheelFloodTerminal()
  const jediTerm = attacherCaps
    ? JETBRAINS_IDES.includes(attacherCaps.terminal ?? '')
    : terminalCapabilities.isJetBrainsIdeTerminal()
  if (
    cachedConfig &&
    cachedConfig.xtversion === (xtversion ?? '(no reply)') &&
    cachedConfig.wheelFlood === wheelFlood &&
    cachedConfig.jediTerm === jediTerm
  ) {
    return cachedConfig
  }
  const xtermJs = isXtermJs()
  const wtSession = !!process.env.WT_SESSION
  const platform = process.platform
  cachedConfig = {
    useDecayCurve:
      !wheelFlood && (xtermJs || platform === 'win32' || wtSession),
    useAdaptiveDrain: xtermJs && !wheelFlood,
    // JetBrains terminals: base 2, CLAUDE_CODE_SCROLL_SPEED is not read
    base: jediTerm ? 2 : readScrollSpeedBase(xtermJs, wheelFlood),
    xtermJs,
    wheelFlood,
    jediTerm,
    termProgram: process.env.TERM_PROGRAM ?? 'unset',
    termProgramVersion: process.env.TERM_PROGRAM_VERSION ?? 'unset',
    xtversion: xtversion ?? '(no reply)',
    wtSession,
    scrollSpeedEnv: process.env.CLAUDE_CODE_SCROLL_SPEED ?? 'unset',
    platform,
  }
  return cachedConfig
}

// Cursor, and the integrated terminal of VS Code 1.92 through 1.104
export function isWheelFloodTerminal(): boolean {
  if (process.env.CURSOR_TRACE_ID !== undefined) return true
  if (process.env.VSCODE_GIT_ASKPASS_MAIN?.includes('cursor')) return true
  if (process.env.TERM_PROGRAM === 'vscode') {
    const version = parseVersion(process.env.TERM_PROGRAM_VERSION)
    if (version !== null && version >= 1_092_000 && version < 1_105_000) {
      return true
    }
  }
  return false
}

// "1.92.0" → 1092000; null when the string is not x.y.z
function parseVersion(version: string | undefined): number | null {
  if (!version) return null
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!match) return null
  return +match[1]! * 1e6 + +match[2]! * 1000 + +match[3]!
}

/** Read CLAUDE_CODE_SCROLL_SPEED, default 1 (3 in xterm.js terminals, on win32
 *  and in Windows Terminal; 1 in wheel-flood terminals), clamp (0, 20].
 *  Some terminals pre-multiply wheel events (ghostty discrete=3, iTerm2
 *  "faster scroll") — base=1 is correct there. Others send 1 event/notch —
 *  set CLAUDE_CODE_SCROLL_SPEED=3 to match vim/nvim/opencode. We can't
 *  detect which kind of terminal we're in, hence the knob. Called lazily
 *  from getScrollWheelConfig so globalSettings.env has loaded. */
export function readScrollSpeedBase(
  xtermJs: boolean,
  wheelFlood: boolean,
): number {
  const defaultBase =
    !wheelFlood &&
    (xtermJs || process.platform === 'win32' || process.env.WT_SESSION)
      ? 3
      : 1
  const raw = process.env.CLAUDE_CODE_SCROLL_SPEED
  if (!raw) return defaultBase
  const n = parseFloat(raw)
  return Number.isNaN(n) || n <= 0 ? defaultBase : Math.min(n, 20)
}
