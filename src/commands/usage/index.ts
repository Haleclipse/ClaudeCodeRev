import type { Command } from '../../commands.js'

export default {
  type: 'local-jsx',
  name: 'usage',
  description: 'Show plan usage limits',
  availability: ['claude-ai'],
  requires: { ink: true },
  load: () => import('./usage.js'),
} satisfies Command
