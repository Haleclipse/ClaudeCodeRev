import type { Command } from '../../commands.js'

const rename = {
  type: 'local-jsx',
  name: 'rename',
  aliases: ['name'],
  description: 'Rename the current conversation',
  immediate: true,
  argumentHint: '[name]',
  requires: { ink: true },
  load: () => import('./rename.js'),
} satisfies Command

// Text-only variant for Remote Control input.
export const renameNonInteractive = {
  type: 'local',
  name: 'rename',
  aliases: ['name'],
  supportsNonInteractive: true,
  description: 'Rename the current conversation',
  argumentHint: '[name]',
  load: () => import('./rename-noninteractive.js'),
} satisfies Command

export default rename
