// /stop, enabled only inside a background session. The local variant serves
// Remote Control.
import type { Command } from '../../commands.js'
import { isBgSession } from '../../utils/concurrentSessions.js'

const stop = {
  type: 'local-jsx',
  name: 'stop',
  description:
    'Stop this background session; transcript and worktree are kept',
  immediate: true,
  isEnabled: isBgSession,
  requires: { ink: true },
  load: () => import('./stop.js'),
} satisfies Command

export const stopNonInteractive = {
  type: 'local',
  name: 'stop',
  supportsNonInteractive: true,
  description:
    'Stop this background session; transcript and worktree are kept',
  isEnabled: isBgSession,
  load: () => import('./stop-noninteractive.js'),
} satisfies Command

export default stop
