import { logEvent } from '../../services/analytics/index.js'
import type { LocalCommandCall } from '../../types/command.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'
import { relaunchSession } from '../../utils/relaunch.js'
import {
  getInitialSettings,
  updateSettingsForSource,
} from '../../utils/settings/settings.js'

const TUI_MODES = ['default', 'fullscreen']

export const call: LocalCommandCall = async args => {
  const arg = args.trim().toLowerCase()
  if (arg === '') {
    return {
      type: 'text',
      value: `Current renderer: ${getInitialSettings().tui ?? (isFullscreenEnvEnabled() ? 'fullscreen' : 'default')}. Usage: /tui <${TUI_MODES.join('|')}>`,
    }
  }
  if (!TUI_MODES.includes(arg)) {
    return {
      type: 'text',
      value: `Unknown renderer "${arg}". Usage: /tui <${TUI_MODES.join('|')}>`,
    }
  }
  const mode = arg as 'default' | 'fullscreen'
  const fullscreen = mode === 'fullscreen'
  if (fullscreen === isFullscreenEnvEnabled()) {
    return { type: 'text', value: `Already using the ${mode} renderer.` }
  }
  const { error } = updateSettingsForSource('userSettings', { tui: mode })
  if (error) {
    return { type: 'text', value: `Failed to save setting: ${error.message}` }
  }
  logEvent('tengu_tui_command', { fullscreen })
  return relaunchSession({
    freshIfNoTranscript: true,
    env: { CLAUDE_CODE_TUI_JUST_SWITCHED: mode },
    dropEnv: ['CLAUDE_CODE_NO_FLICKER', 'CLAUDE_CODE_FORCE_FULLSCREEN_UPSELL'],
  })
}
