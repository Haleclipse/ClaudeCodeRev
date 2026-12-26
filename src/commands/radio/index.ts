import type { Command } from '../../commands.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'

const radio = {
  type: 'local',
  name: 'radio',
  description: 'Listen to Claude FM lo-fi radio',
  isEnabled: () =>
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_velvet_static', false),
  supportsNonInteractive: false,
  requires: {},
  load: () => import('./radio.js'),
} satisfies Command

export default radio
