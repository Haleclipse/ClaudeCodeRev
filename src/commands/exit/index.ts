import type { Command } from '../../commands.js'

const exit = {
  type: 'local-jsx',
  name: 'exit',
  aliases: ['quit'],
  description: 'Exit the CLI',
  immediate: true,
  requires: { ink: true },
  load: () => import('./exit.js'),
} satisfies Command

export const exitNonInteractive = {
  type: 'local',
  name: 'exit',
  supportsNonInteractive: true,
  description: 'Exit the CLI',
  load: () => import('./exit-noninteractive.js'),
} satisfies Command

export default exit
