import type { Command } from '../../commands.js'

const tui = {
  type: 'local-jsx',
  name: 'tui',
  description: 'Set the terminal UI renderer (default | fullscreen)',
  argumentHint: '[default|fullscreen]',
  load: () => import('./tui.js'),
} satisfies Command

export default tui
