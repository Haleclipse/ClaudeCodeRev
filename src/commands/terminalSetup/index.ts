import type { Command } from '../../commands.js'
import { env } from '../../utils/env.js'

// Terminals that natively support CSI u / Kitty keyboard protocol
const NATIVE_CSIU_TERMINALS: Record<string, string> = {
  ghostty: 'Ghostty',
  kitty: 'Kitty',
  WarpTerminal: 'Warp',
  WezTerm: 'WezTerm',
  'windows-terminal': 'Windows Terminal',
}

const terminalSetup = {
  type: 'local-jsx',
  name: 'terminal-setup',
  get description() {
    if (env.terminal === 'Apple_Terminal') {
      return 'Enable Option+Enter key binding for newlines and visual bell'
    }
    if (
      env.terminal !== null &&
      Object.hasOwn(NATIVE_CSIU_TERMINALS, env.terminal)
    ) {
      return `Check terminal setup (Shift+Enter is natively supported in ${NATIVE_CSIU_TERMINALS[env.terminal]})`
    }
    // In iTerm2, also under tmux or screen
    if (
      process.env.__CFBundleIdentifier === 'com.googlecode.iterm2' &&
      (env.terminal === 'iTerm.app' ||
        env.terminal === 'tmux' ||
        env.terminal === 'screen' ||
        env.terminal === null)
    ) {
      return 'Enable iTerm2 clipboard access for /copy'
    }
    return 'Install Shift+Enter key binding for newlines'
  },
  requires: { ink: true },
  load: () => import('./terminalSetup.js'),
} satisfies Command

export default terminalSetup
