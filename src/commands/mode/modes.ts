import { PERMISSION_MODES } from '../../types/permissions.js'

/** The permission modes /mode can switch to. */
export const SELECTABLE_MODES = PERMISSION_MODES.filter(
  mode => mode !== 'bypassPermissions',
)
