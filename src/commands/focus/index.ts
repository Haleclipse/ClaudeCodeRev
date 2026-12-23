import type { Command } from '../../commands.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'

const focus = {
  type: 'local-jsx',
  name: 'focus',
  description:
    'Toggle focus view (show only your prompt, a tool summary, and the final response)',
  isEnabled: isFullscreenEnvEnabled,
  immediate: true,
  requires: { ink: true },
  load: () =>
    Promise.resolve({
      async call(onDone, context) {
        const enabled = !context.getAppState().briefTranscript
        context.setAppState(prev =>
          prev.briefTranscript === enabled
            ? prev
            : { ...prev, briefTranscript: enabled },
        )
        if (getGlobalConfig().briefTranscript !== enabled) {
          saveGlobalConfig(prev => ({ ...prev, briefTranscript: enabled }))
        }
        onDone(enabled ? 'Focus view enabled' : 'Focus view disabled', {
          display: 'system',
        })
        return null
      },
    }),
} satisfies Command

export default focus
