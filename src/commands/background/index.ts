import type { Command } from '../../commands.js'

const background = {
  type: 'local-jsx',
  name: 'background',
  aliases: ['bg'],
  description: 'Send this session to the background and free the terminal',
  argumentHint: '[prompt]',
  // With no task text it runs right away, mid-turn too
  immediate: (args: string) => !args.trim(),
  isEnabled: () => true,
  load: () => import('./background.js'),
} satisfies Command

export default background
