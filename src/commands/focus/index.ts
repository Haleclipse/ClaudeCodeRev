import { getSystemPromptSectionCache } from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'
import { getInitialSettings } from '../../utils/settings/settings.js'

const focus = {
  type: 'local-jsx',
  name: 'focus',
  description:
    'Toggle focus view (show only your prompt, a tool summary, and the final response)',
  immediate: true,
  requires: { ink: true },
  load: () =>
    Promise.resolve({
      async call(onDone, context) {
        const needsFullscreen =
          'Focus view needs the fullscreen renderer. Run /tui fullscreen to switch (this restarts and resumes your session), or set CLAUDE_CODE_NO_FLICKER=1 and restart.'
        // Without the fullscreen renderer the view can't be turned on, only
        // explained or turned off
        if (!isFullscreenEnvEnabled()) {
          if (getInitialSettings().viewMode === 'focus') {
            onDone(
              `Focus view is set by "viewMode": "focus" in settings.json — remove it there and restart Claude Code to turn it off. ${needsFullscreen}`,
              { display: 'system' },
            )
            return null
          }
          if (
            context.getAppState().briefTranscript ||
            getGlobalConfig().briefTranscript
          ) {
            context.onQueryEvent?.({
              type: 'apply_flag_settings',
              settings: { briefTranscript: false },
            })
            if (getGlobalConfig().briefTranscript) {
              saveGlobalConfig(prev => ({ ...prev, briefTranscript: false }))
            }
            getSystemPromptSectionCache().delete('focus_mode')
            getSystemPromptSectionCache().delete('focus_mode:L')
            onDone(`Focus view disabled. ${needsFullscreen}`, {
              display: 'system',
            })
            return null
          }
          onDone(needsFullscreen, { display: 'system' })
          return null
        }

        const enabled = !context.getAppState().briefTranscript
        context.onQueryEvent?.({
          type: 'apply_flag_settings',
          settings: { briefTranscript: enabled },
        })
        if (getGlobalConfig().briefTranscript !== enabled) {
          saveGlobalConfig(prev => ({ ...prev, briefTranscript: enabled }))
        }
        getSystemPromptSectionCache().delete('focus_mode')
        getSystemPromptSectionCache().delete('focus_mode:L')
        onDone(enabled ? 'Focus view enabled' : 'Focus view disabled', {
          display: 'system',
        })
        return null
      },
    }),
} satisfies Command

export default focus
