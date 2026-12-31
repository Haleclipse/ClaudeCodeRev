/**
 * Fired after the permission context changed (mode switch or new rules), once
 * the queued prompts have rechecked. Open permission dialogs recheck on it.
 */
import { createSignal } from '../../../utils/signal.js'

export const permissionModeChangedSignal = createSignal()
