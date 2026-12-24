import type { Command } from '../../commands.js'
import { isBgSession } from '../../utils/concurrentSessions.js'

/** Inputs that exit like /exit, without the slash. */
export const EXIT_COMMAND_ALIASES = ['exit', 'quit', ':q', ':q!', ':wq', ':wq!']

function getExitDescription(): string {
  return isBgSession()
    ? 'Detach from this background session (it keeps running)'
    : 'Exit the CLI'
}

const exit = {
  type: 'local-jsx',
  name: 'exit',
  aliases: ['quit'],
  get description() {
    return getExitDescription()
  },
  immediate: true,
  requires: { ink: true },
  load: () => import('./exit.js'),
} satisfies Command

export const exitNonInteractive = {
  type: 'local',
  name: 'exit',
  supportsNonInteractive: true,
  get description() {
    return getExitDescription()
  },
  load: () => import('./exit-noninteractive.js'),
} satisfies Command

export default exit
