import { spawnSync } from 'child_process'
import { getIsInteractive } from '../bootstrap/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { logForDebugging } from './debug.js'
import { getKnownEntrypoint } from './entrypoint.js'
import { isEnvDefinedFalsy, isEnvTruthy } from './envUtils.js'
import { execFileNoThrow } from './execFileNoThrow.js'
import { getPlatform } from './platform.js'
import { getInitialSettings } from './settings/settings.js'

export type FullscreenState = {
  loggedTmuxCcDisable: boolean
  loggedWinSshDisable: boolean
  checkedTmuxMouseHint: boolean
  checkedTmuxFocusHint: boolean
  /**
   * Cached result from `tmux display-message -p '#{client_control_mode}'`.
   * undefined = not yet queried (or probe failed) — env heuristic stays authoritative.
   */
  tmuxControlModeProbed: boolean | undefined
  // Cached tengu_pewter_brook value. undefined = not yet read.
  gbGateCached: boolean | undefined
  // Cached tengu_amber_creek value. undefined = not yet read.
  downsellGateCached: boolean | undefined
}

/** Once-per-session flags and the tmux -CC probe cache. */
export function createFullscreenState(): FullscreenState {
  return {
    loggedTmuxCcDisable: false,
    loggedWinSshDisable: false,
    checkedTmuxMouseHint: false,
    checkedTmuxFocusHint: false,
    tmuxControlModeProbed: undefined,
    gbGateCached: undefined,
    downsellGateCached: undefined,
  }
}

// Module-level state used when callers don't pass their own.
export const defaultState = createFullscreenState()

/**
 * Env-var heuristic for iTerm2's tmux integration mode (`tmux -CC` / `tmux -2CC`).
 *
 * In `-CC` mode, iTerm2 renders tmux panes as native splits — tmux runs
 * as a server (TMUX is set) but iTerm2 is the actual terminal emulator
 * for each pane, so TERM_PROGRAM stays `iTerm.app` and TERM is iTerm2's
 * default (xterm-*). Contrast with regular tmux-inside-iTerm2, where tmux
 * overwrites TERM_PROGRAM to `tmux` and sets TERM to screen-* or tmux-*.
 *
 * This heuristic has known holes (SSH often doesn't propagate TERM_PROGRAM;
 * .tmux.conf can override TERM) — probeTmuxControlModeSync() is the
 * authoritative backstop. Kept as a zero-subprocess fast path.
 */
function isTmuxControlModeEnvHeuristic(): boolean {
  if (!process.env.TMUX) return false
  if (process.env.TERM_PROGRAM !== 'iTerm.app') return false
  // Belt-and-suspenders: in regular tmux TERM is screen-* or tmux-*;
  // in -CC mode iTerm2 sets its own TERM (xterm-*).
  const term = process.env.TERM ?? ''
  return !term.startsWith('screen') && !term.startsWith('tmux')
}

/**
 * Sync one-shot probe: asks tmux directly whether this client is in control
 * mode via `#{client_control_mode}`. Runs on first isTmuxControlMode() call
 * when the env heuristic can't decide; result is cached.
 *
 * Sync (spawnSync) because the answer gates whether we enter fullscreen — an
 * async probe raced against React render and lost: coder-tmux (ssh → tmux -CC
 * on a remote box) doesn't propagate TERM_PROGRAM, so the env heuristic missed,
 * and by the time the async probe resolved we'd already entered alt-screen with
 * mouse tracking enabled. Mouse wheel is dead in iTerm2's -CC integration, so
 * users couldn't scroll at all.
 *
 * Cost: one ~5ms subprocess, only when $TMUX is set AND $TERM_PROGRAM is unset
 * (the SSH-into-tmux case). Local iTerm2 -CC and non-tmux paths skip the spawn.
 *
 * The TMUX env check MUST come first — without it, display-message would
 * query whatever tmux server happens to be running rather than our client.
 */
function probeTmuxControlModeSync(state: FullscreenState): void {
  // Seed cache with heuristic result so early returns below don't leave it
  // undefined — isTmuxControlMode() is called 15+ times per render, and an
  // undefined cache would re-enter this function (re-spawning tmux in the
  // failure case) on every call.
  state.tmuxControlModeProbed = isTmuxControlModeEnvHeuristic()
  if (state.tmuxControlModeProbed) return
  if (!process.env.TMUX) return
  // Only probe when iTerm might be involved: TERM_PROGRAM is iTerm.app
  // (covered above) or not set (SSH often doesn't propagate it). When
  // TERM_PROGRAM is explicitly a non-iTerm terminal, skip — tmux -CC is
  // an iTerm-only feature, so the subprocess would be wasted.
  if (process.env.TERM_PROGRAM) return
  let result
  try {
    result = spawnSync(
      'tmux',
      ['display-message', '-p', '#{client_control_mode}'],
      { encoding: 'utf8', timeout: 2000 },
    )
  } catch {
    // spawnSync can throw on some platforms (e.g. ENOENT on Windows if tmux
    // is absent and the runtime surfaces it as an exception rather than in
    // result.error). Treat the same as a non-zero exit.
    return
  }
  // Non-zero exit / spawn error: tmux too old (format var added in 2.4) or
  // unavailable. Keep the heuristic result cached.
  if (result.status !== 0) return
  state.tmuxControlModeProbed = result.stdout.trim() === '1'
}

/**
 * True when running under `tmux -CC` (iTerm2 integration mode).
 *
 * The alt-screen / mouse-tracking path in fullscreen mode is unrecoverable
 * in -CC mode (double-click corrupts terminal state; mouse wheel is dead),
 * so callers auto-disable fullscreen.
 *
 * Lazily probes tmux on first call when the env heuristic can't decide.
 */
export function isTmuxControlMode(
  state: FullscreenState = defaultState,
): boolean {
  if (state.tmuxControlModeProbed === undefined) probeTmuxControlModeSync(state)
  return state.tmuxControlModeProbed ?? false
}

export function _resetTmuxControlModeProbeForTesting(): void {
  defaultState.tmuxControlModeProbed = undefined
  defaultState.loggedTmuxCcDisable = false
}

/**
 * True on Windows when the process runs inside an SSH session
 * (SSH_CONNECTION, SSH_CLIENT or SSH_TTY set).
 */
export function isWindowsOverSsh(): boolean {
  if (getPlatform() !== 'windows') return false
  return Boolean(
    process.env.SSH_CONNECTION ||
      process.env.SSH_CLIENT ||
      process.env.SSH_TTY,
  )
}

/**
 * Env opt-outs: CLAUDE_CODE_NO_FLICKER set to a falsy value, or
 * CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN set to a truthy one.
 */
function isFullscreenDisabledByEnv(): boolean {
  return (
    isEnvDefinedFalsy(process.env.CLAUDE_CODE_NO_FLICKER) ||
    isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN)
  )
}

/**
 * Whether the fullscreen renderer is enabled. Always off for the local-agent
 * entrypoint. A background session is always on. Otherwise the env opt-outs
 * decide first (CLAUDE_CODE_NO_FLICKER=0 or
 * CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN), then CLAUDE_CODE_NO_FLICKER=1 opts
 * in, then tmux -CC (off), then Windows over SSH (off), then the `tui`
 * setting; when that is unset, the tengu_amber_creek gate turns it on, else
 * the tengu_pewter_brook gate decides (both default off, cached).
 */
export function isFullscreenEnvEnabled(
  state: FullscreenState = defaultState,
): boolean {
  if (getKnownEntrypoint() === 'local-agent') return false
  // Background sessions are always fullscreen, ahead of the env opt-outs.
  if (process.env.CLAUDE_CODE_SESSION_KIND === 'bg') return true
  // Explicit user opt-out comes before everything below.
  if (isFullscreenDisabledByEnv()) return false
  // Explicit opt-in overrides auto-detection (escape hatch).
  if (isEnvTruthy(process.env.CLAUDE_CODE_NO_FLICKER)) return true
  // Auto-disable under tmux -CC: alt-screen + mouse tracking corrupts
  // terminal state on double-click and mouse wheel is dead.
  if (isTmuxControlMode(state)) {
    if (!state.loggedTmuxCcDisable) {
      state.loggedTmuxCcDisable = true
      logForDebugging(
        'fullscreen disabled: tmux -CC (iTerm2 integration mode) detected · set CLAUDE_CODE_NO_FLICKER=1 to override',
      )
    }
    return false
  }
  if (isWindowsOverSsh()) {
    if (!state.loggedWinSshDisable) {
      state.loggedWinSshDisable = true
      logForDebugging(
        'fullscreen disabled: Windows over SSH (ConPTY re-rendering) detected · set CLAUDE_CODE_NO_FLICKER=1 to override',
      )
    }
    return false
  }
  switch (getInitialSettings().tui) {
    case 'fullscreen':
      return true
    case 'default':
      return false
  }
  if (isFullscreenDownsellGateOn(state)) return true
  state.gbGateCached ??= getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_pewter_brook',
    false,
  )
  return state.gbGateCached
}

/**
 * The tengu_amber_creek gate (default off), cached: fullscreen by default when
 * `tui` is unset, with a notice on how to go back.
 */
function isFullscreenDownsellGateOn(
  state: FullscreenState = defaultState,
): boolean {
  state.downsellGateCached ??= getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_amber_creek',
    false,
  )
  return state.downsellGateCached
}

/**
 * The agents view's own fullscreen decision: the env opt-outs first (off),
 * then CLAUDE_CODE_NO_FLICKER=1 (on), then Windows over SSH (off), otherwise
 * on except under tmux -CC. The `tui` setting and the tengu_pewter_brook gate
 * are not consulted.
 */
export function isFleetViewFullscreen(
  state: FullscreenState = defaultState,
): boolean {
  if (isFullscreenDisabledByEnv()) return false
  if (isEnvTruthy(process.env.CLAUDE_CODE_NO_FLICKER)) return true
  if (isWindowsOverSsh()) return false
  return !isTmuxControlMode(state)
}

/**
 * Which step of isFullscreenEnvEnabled() decides the renderer (same order,
 * minus its local-agent step, and without caching the gate value). Reported in
 * telemetry.
 */
export function getFullscreenEntryPath(
  state: FullscreenState = defaultState,
):
  | 'env_off'
  | 'env_on'
  | 'tmux_cc_auto_off'
  | 'win_ssh_auto_off'
  | 'bg_forced_on'
  | 'settings_on'
  | 'settings_off'
  | 'downsell_on'
  | 'gb_on'
  | 'gb_off' {
  if (process.env.CLAUDE_CODE_SESSION_KIND === 'bg') return 'bg_forced_on'
  if (isFullscreenDisabledByEnv()) return 'env_off'
  if (isEnvTruthy(process.env.CLAUDE_CODE_NO_FLICKER)) return 'env_on'
  if (isTmuxControlMode(state)) return 'tmux_cc_auto_off'
  if (isWindowsOverSsh()) return 'win_ssh_auto_off'
  switch (getInitialSettings().tui) {
    case 'fullscreen':
      return 'settings_on'
    case 'default':
      return 'settings_off'
  }
  if (
    state.downsellGateCached ??
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_amber_creek', false)
  )
    return 'downsell_on'
  return (state.gbGateCached ??
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_pewter_brook', false))
    ? 'gb_on'
    : 'gb_off'
}

/** The renderer an entry path leads to, for event metadata. */
export function getRendererModeForEntryPath(
  entryPath: ReturnType<typeof getFullscreenEntryPath> | 'ant_default',
): 'fullscreen' | 'default' {
  switch (entryPath) {
    case 'env_on':
    case 'bg_forced_on':
    case 'settings_on':
    case 'ant_default':
    case 'downsell_on':
    case 'gb_on':
      return 'fullscreen'
    case 'env_off':
    case 'tmux_cc_auto_off':
    case 'win_ssh_auto_off':
    case 'settings_off':
    case 'gb_off':
      return 'default'
  }
}

/**
 * Explicit CLAUDE_CODE_NO_FLICKER setting ('on' / 'off'), or undefined when
 * unset. Reported in tengu_init.
 */
export function getNoFlickerEnvSetting(): 'on' | 'off' | undefined {
  if (isEnvTruthy(process.env.CLAUDE_CODE_NO_FLICKER)) return 'on'
  if (isEnvDefinedFalsy(process.env.CLAUDE_CODE_NO_FLICKER)) return 'off'
  return undefined
}

/**
 * Whether fullscreen mode should enable SGR mouse tracking (DEC 1000/1002/1006).
 * Set CLAUDE_CODE_DISABLE_MOUSE=1 to keep alt-screen + virtualized scroll
 * (keyboard PgUp/PgDn/Ctrl+Home/End still work) but skip mouse capture,
 * so tmux/kitty/terminal-native copy-on-select keeps working.
 *
 * Compare with CLAUDE_CODE_NO_FLICKER=0 which is all-or-nothing — it also
 * disables alt-screen and virtualized scrollback.
 */
export function isMouseTrackingEnabled(): boolean {
  return !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_MOUSE)
}

/**
 * True when the fullscreen alt-screen layout is actually rendering —
 * requires an interactive REPL session AND the env var not explicitly
 * set falsy. Headless paths (--print, SDK, in-process teammates) never
 * enter fullscreen, so features that depend on alt-screen re-rendering
 * should gate on this.
 */
export function isFullscreenActive(
  state: FullscreenState = defaultState,
): boolean {
  return getIsInteractive() && isFullscreenEnvEnabled(state)
}

/**
 * One-time hint for tmux users in fullscreen with `mouse off`.
 *
 * tmux's `mouse` option is session-scoped by design — there is no
 * pane-level equivalent. We used to `tmux set mouse on` when entering
 * alt-screen so wheel scrolling worked, but that changed mouse behavior
 * for every sibling pane (vim, less, shell) and leaked on kill-pane or
 * when multiple CC instances raced on restore. Now we leave tmux state
 * alone — same as vim/less/htop — and just tell the user their options.
 *
 * Fire-and-forget from REPL startup. Returns the hint text once per
 * session if TMUX is set, fullscreen is active, and tmux's current
 * `mouse` option is off; null otherwise.
 */
export async function maybeGetTmuxMouseHint(
  state: FullscreenState = defaultState,
): Promise<string | null> {
  if (!process.env.TMUX) return null
  // tmux -CC auto-disables fullscreen above, but belt-and-suspenders.
  if (!isFullscreenActive(state) || isTmuxControlMode(state)) return null
  if (state.checkedTmuxMouseHint) return null
  state.checkedTmuxMouseHint = true
  // -A includes inherited values: `show -v mouse` returns empty when the
  // option is set globally (`set -g mouse on` in .tmux.conf) but not at
  // session level — which is the common case. -A gives the effective value.
  const { stdout, code } = await execFileNoThrow(
    'tmux',
    ['show', '-Av', 'mouse'],
    { useCwd: false, timeout: 2000 },
  )
  if (code !== 0 || stdout.trim() === 'on') return null
  return "tmux detected · scroll with PgUp/PgDn · or add 'set -g mouse on' to ~/.tmux.conf for wheel scroll"
}

/**
 * One-time hint for tmux users whose global `focus-events` option is off.
 * Unlike the mouse hint this does not require fullscreen.
 *
 * Fire-and-forget from REPL startup. Returns the hint text once per
 * session if TMUX is set (not -CC) and `tmux show -gv focus-events` is not
 * "on"; null otherwise.
 */
export async function maybeGetTmuxFocusHint(
  state: FullscreenState = defaultState,
): Promise<string | null> {
  if (!process.env.TMUX) return null
  if (isTmuxControlMode(state)) return null
  if (state.checkedTmuxFocusHint) return null
  state.checkedTmuxFocusHint = true
  const { stdout, code } = await execFileNoThrow(
    'tmux',
    ['show', '-gv', 'focus-events'],
    { useCwd: false, timeout: 2000 },
  )
  if (code !== 0 || stdout.trim() === 'on') return null
  return "tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf and reattach for focus tracking"
}

/** Test-only: reset the module-level once-per-session flags. */
export function _resetForTesting(): void {
  defaultState.loggedTmuxCcDisable = false
  defaultState.checkedTmuxMouseHint = false
  defaultState.checkedTmuxFocusHint = false
}
