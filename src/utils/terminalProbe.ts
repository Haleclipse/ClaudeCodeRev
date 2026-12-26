// One-time report of the terminal the REPL runs in (tengu_terminal_probe).
import { setRendererModeForAnalytics } from '../bootstrap/state.js'
import {
  getXtversionName,
  isSynchronizedOutputSupported,
} from '../ink/terminal.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { env } from './env.js'
import {
  getFullscreenEntryPath,
  getRendererModeForEntryPath,
  isTmuxControlMode,
} from './fullscreen.js'

let terminalProbeLogged = false

function getMultiplexer(): 'tmux_cc' | 'tmux' | 'zellij' | 'screen' | 'none' {
  if (process.env.TMUX) return isTmuxControlMode() ? 'tmux_cc' : 'tmux'
  if (process.env.ZELLIJ != null) return 'zellij'
  if (process.env.STY) return 'screen'
  return 'none'
}

export function logTerminalProbe(): void {
  if (terminalProbeLogged) return
  terminalProbeLogged = true
  const entryPath = getFullscreenEntryPath()
  setRendererModeForAnalytics(getRendererModeForEntryPath(entryPath))
  logEvent('tengu_terminal_probe', {
    xtversion: (getXtversionName() ??
      'no_reply') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    term_program_version: (process.env.TERM_PROGRAM_VERSION ??
      'unset') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    is_ssh: env.isSSH(),
    multiplexer:
      getMultiplexer() as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    term_rows: process.stdout.rows ?? 0,
    term_cols: process.stdout.columns ?? 0,
    dec2026_allowlist: isSynchronizedOutputSupported(),
    renderer_entry_path:
      entryPath as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}
