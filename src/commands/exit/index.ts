import type { Command } from '../../commands.js'

/** Inputs that exit like /exit, without the slash. */
export const EXIT_COMMAND_ALIASES = ['exit', 'quit', ':q', ':q!', ':wq', ':wq!']

const exit = {
  type: 'local-jsx',
  name: 'exit',
  aliases: ['quit'],
  description: 'Exit the CLI (in a background session: detach or stop)',
  immediate: true,
  requires: { ink: true },
  load: () => import('./exit.js'),
} satisfies Command

export const exitNonInteractive = {
  type: 'local',
  name: 'exit',
  supportsNonInteractive: true,
  description: 'Exit the CLI (in a background session: detach or stop)',
  load: () => import('./exit-noninteractive.js'),
} satisfies Command

export default exit
