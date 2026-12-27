import { getAttacherCaps } from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'
import { terminalCapabilities } from '../../ink/terminal-capabilities.js'
import { JETBRAINS_IDES } from '../../utils/env.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'

const scrollSpeed = {
  type: 'local-jsx',
  name: 'scroll-speed',
  description: 'Adjust mouse wheel scroll speed',
  // Fullscreen only; JetBrains terminals read a fixed speed. A background
  // session goes by the terminal of the attached client
  isEnabled: () => {
    if (!isFullscreenEnvEnabled()) return false
    const caps = getAttacherCaps()
    return !(caps
      ? JETBRAINS_IDES.includes(caps.terminal ?? '')
      : terminalCapabilities.isJetBrainsIdeTerminal())
  },
  load: () => import('./scroll-speed.js'),
} satisfies Command

export default scrollSpeed
