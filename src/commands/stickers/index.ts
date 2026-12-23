import type { Command } from '../../commands.js'

const stickers = {
  type: 'local',
  name: 'stickers',
  description: 'Order Claude Code stickers',
  supportsNonInteractive: false,
  requires: {},
  load: () => import('./stickers.js'),
} satisfies Command

export default stickers
