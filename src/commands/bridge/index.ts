import { isBridgeEnabled } from '../../bridge/bridgeEnabled.js'
import type { Command } from '../../commands.js'

const bridge = {
  type: 'local-jsx',
  name: 'remote-control',
  aliases: ['rc'],
  description: 'Control this session from your phone or claude.ai/code',
  argumentHint: '[name]',
  isEnabled: isBridgeEnabled,
  get isHidden() {
    return !isBridgeEnabled()
  },
  immediate: true,
  load: () => import('./bridge.js'),
} satisfies Command

export default bridge
