import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'
import { isAutoCompactWindowConfigurable } from '../../services/compact/autoCompact.js'

/**
 * Gate for both definitions. It is false in non-interactive sessions, so the
 * non-interactive definition is never enabled.
 */
function isAutocompactCommandEnabled(): boolean {
  return isAutoCompactWindowConfigurable()
}

export const autocompact: Command = {
  type: 'local-jsx',
  name: 'autocompact',
  description: 'Configure the auto-compact window size',
  isEnabled: () =>
    isAutocompactCommandEnabled() && !getIsNonInteractiveSession(),
  isHidden: false,
  argumentHint: '[auto|<tokens>]',
  load: () => import('./autocompact.js'),
  userFacingName() {
    return 'autocompact'
  },
}

export const autocompactNonInteractive: Command = {
  type: 'local',
  name: 'autocompact',
  supportsNonInteractive: true,
  description: 'Configure the auto-compact window size',
  get isHidden() {
    return !getIsNonInteractiveSession()
  },
  isEnabled() {
    return isAutocompactCommandEnabled() && getIsNonInteractiveSession()
  },
  argumentHint: '[auto|<tokens>]',
  load: () => import('./autocompact-noninteractive.js'),
  userFacingName() {
    return 'autocompact'
  },
}
