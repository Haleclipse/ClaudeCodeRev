import { getScrollWheelConfig } from '../../ink/scrollWheelConfig.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import type { LocalCommandCall } from '../../types/command.js'
import { isBgSession } from '../../utils/concurrentSessions.js'
import {
  defaultState,
  getFullscreenEntryPath,
  isFullscreenEnvEnabled,
} from '../../utils/fullscreen.js'
import { relaunchSession } from '../../utils/relaunch.js'
import {
  getInitialSettings,
  updateSettingsForSource,
} from '../../utils/settings/settings.js'

const TUI_MODES = ['default', 'fullscreen']

export const call: LocalCommandCall = async (args, context) => {
  const arg = args.trim().toLowerCase()
  const currentRenderer =
    getInitialSettings().tui ??
    (isFullscreenEnvEnabled() ? 'fullscreen' : 'default')
  if (arg === '') {
    return {
      type: 'text',
      value: `Current renderer: ${currentRenderer}. Usage: /tui <${TUI_MODES.join('|')}>`,
    }
  }
  if (!TUI_MODES.includes(arg)) {
    return {
      type: 'text',
      value: `Unknown renderer "${arg}". Usage: /tui <${TUI_MODES.join('|')}>`,
    }
  }
  const mode = arg as 'default' | 'fullscreen'
  if (isBgSession()) {
    return {
      type: 'text',
      value:
        'Renderer switching isn’t available in a background session — press ← to detach and run /tui from a foreground session.',
    }
  }
  const fullscreen = mode === 'fullscreen'
  // Already on the requested renderer but with `tui` unset: the setting is
  // still written, without restarting.
  const alreadyUsing = fullscreen === isFullscreenEnvEnabled()
  if (alreadyUsing && getInitialSettings().tui !== undefined) {
    return { type: 'text', value: `Already using the ${mode} renderer.` }
  }
  // The restart would take running background tasks with it
  if (!alreadyUsing) {
    const tasks = context.taskRegistry.all()
    const hasActiveTasks = (
      Object.values(tasks) as Array<{ status: string; type: string }>
    ).some(
      task =>
        (task.status === 'running' || task.status === 'pending') &&
        task.type !== 'remote_agent' &&
        task.type !== 'mcp_task',
    )
    if (hasActiveTasks) {
      logEvent('tengu_tui_refused', { active_tasks: true })
      return {
        type: 'text',
        value:
          'Cannot switch renderers while background tasks are running — wait for them to finish (or stop them via /tasks), then run /tui again.',
      }
    }
  }
  const entryPath = getFullscreenEntryPath()
  const { error } = updateSettingsForSource('userSettings', { tui: mode })
  if (error) {
    return { type: 'text', value: `Failed to save setting: ${error.message}` }
  }
  const scrollConfig = getScrollWheelConfig()
  logEvent('tengu_tui_command', {
    fullscreen,
    from: currentRenderer as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    to: mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    session_age_ms: Math.round(process.uptime() * 1000),
    // Back to default right after switching to fullscreen, or after getting
    // it from the tengu_amber_creek gate
    bounce:
      (process.env.CLAUDE_CODE_TUI_JUST_SWITCHED === 'fullscreen' ||
        entryPath === 'downsell_on' ||
        defaultState.downsellGateCached === true) &&
      mode === 'default',
    scroll_decay_curve: scrollConfig.useDecayCurve,
    scroll_base: scrollConfig.base,
    scroll_xtermjs: scrollConfig.xtermJs,
  })
  if (alreadyUsing) {
    return { type: 'text', value: `Already using the ${mode} renderer.` }
  }
  return relaunchSession({
    freshIfNoTranscript: true,
    env: { CLAUDE_CODE_TUI_JUST_SWITCHED: mode },
    dropEnv: [
      'CLAUDE_CODE_NO_FLICKER',
      'CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN',
      'CLAUDE_CODE_FORCE_FULLSCREEN_UPSELL',
    ],
  })
}
