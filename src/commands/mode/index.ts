import type { Command } from '../../commands.js'
import { SELECTABLE_MODES } from './modes.js'

const mode = {
  type: 'local',
  name: 'mode',
  description: `Set the permission mode (${SELECTABLE_MODES.join(', ')})`,
  argumentHint: '<mode>',
  supportsNonInteractive: true,
  isEnabled: () => false,
  get isHidden() {
    return true
  },
  load: () => import('./mode.js'),
} satisfies Command

export default mode
