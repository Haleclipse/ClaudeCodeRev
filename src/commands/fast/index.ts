import type { Command } from '../../commands.js'
import {
  getFastModeModelDisplay,
  isFastModeEnabled,
} from '../../utils/fastMode.js'
import { shouldInferenceConfigCommandBeImmediate } from '../../utils/immediateCommand.js'

const fast = {
  type: 'local-jsx',
  name: 'fast',
  get description() {
    return `Toggle fast mode (${getFastModeModelDisplay()} only)`
  },
  get isHidden() {
    return !isFastModeEnabled()
  },
  argumentHint: '[on|off]',
  get immediate() {
    return shouldInferenceConfigCommandBeImmediate()
  },
  requires: { ink: true },
  thinClientDispatch: 'control-request',
  load: () => import('./fast.js'),
} satisfies Command

// Text-only variant for Remote Control input.
export const fastNonInteractive = {
  type: 'local',
  name: 'fast',
  supportsNonInteractive: true,
  get description() {
    return `Toggle fast mode (${getFastModeModelDisplay()} only)`
  },
  argumentHint: '[on|off]',
  load: () => import('./fast-noninteractive.js'),
} satisfies Command

export default fast
