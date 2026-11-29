import { createSignal } from '../signal.js'

/**
 * Emitted when skills may have changed: skillChangeDetector on skill file
 * changes and dynamic skill loads, refreshActivePlugins after a plugin reload.
 */
export const skillsChanged = createSignal()
