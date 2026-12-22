import { getXtversionName, isXtermJs } from './terminal.js'

/** Wheel scrolling parameters derived from the terminal. Read by the scroll
 *  keybindings (accel curve) and by the renderer (drain algorithm), so the two
 *  agree on terminal detection. */
export type ScrollWheelConfig = {
  useDecayCurve: boolean
  useAdaptiveDrain: boolean
  base: number
  xtermJs: boolean
  termProgram: string
  xtversion: string
  wtSession: boolean
  scrollSpeedEnv: string
  platform: NodeJS.Platform
}

let cachedConfig: ScrollWheelConfig | undefined

/** Cached until the XTVERSION name changes: the probe reply arrives
 *  asynchronously. Windows Terminal (WT_SESSION) gets the decay curve as
 *  xterm.js does. */
export function getScrollWheelConfig(): ScrollWheelConfig {
  const xtversion = getXtversionName()
  if (cachedConfig && cachedConfig.xtversion === (xtversion ?? '(no reply)')) {
    return cachedConfig
  }
  const xtermJs = isXtermJs()
  const wtSession = !!process.env.WT_SESSION
  const platform = process.platform
  cachedConfig = {
    useDecayCurve: xtermJs || platform === 'win32' || wtSession,
    useAdaptiveDrain: xtermJs,
    base: readScrollSpeedBase(xtermJs),
    xtermJs,
    termProgram: process.env.TERM_PROGRAM ?? 'unset',
    xtversion: xtversion ?? '(no reply)',
    wtSession,
    scrollSpeedEnv: process.env.CLAUDE_CODE_SCROLL_SPEED ?? 'unset',
    platform,
  }
  return cachedConfig
}

/** Read CLAUDE_CODE_SCROLL_SPEED, default 1 (3 in xterm.js terminals, on win32
 *  and in Windows Terminal), clamp (0, 20].
 *  Some terminals pre-multiply wheel events (ghostty discrete=3, iTerm2
 *  "faster scroll") — base=1 is correct there. Others send 1 event/notch —
 *  set CLAUDE_CODE_SCROLL_SPEED=3 to match vim/nvim/opencode. We can't
 *  detect which kind of terminal we're in, hence the knob. Called lazily
 *  from getScrollWheelConfig so globalSettings.env has loaded. */
export function readScrollSpeedBase(xtermJs: boolean): number {
  const defaultBase =
    xtermJs || process.platform === 'win32' || process.env.WT_SESSION ? 3 : 1
  const raw = process.env.CLAUDE_CODE_SCROLL_SPEED
  if (!raw) return defaultBase
  const n = parseFloat(raw)
  return Number.isNaN(n) || n <= 0 ? defaultBase : Math.min(n, 20)
}
