import type { Command } from '../../commands.js'

const feedback = {
  aliases: ['share', 'bug'],
  type: 'local-jsx',
  name: 'feedback',
  description: `Submit feedback, report a bug, or share your conversation`,
  argumentHint: '[report]',
  // Listed even when feedback is disabled; call() reports the reason
  // instead of hiding the command (see getFeedbackAvailability).
  requires: { ink: true },
  load: () => import('./feedback.js'),
} satisfies Command

// Not offered to ant users
if (process.env.USER_TYPE === 'ant') {
  Object.assign(feedback, { isEnabled: () => false })
}

export default feedback
