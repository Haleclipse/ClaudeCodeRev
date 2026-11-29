import { createSignal } from '../signal.js'
import type { SettingSource } from './constants.js'

/**
 * Settings-change signal shared by changeDetector (file watch, MDM poll,
 * notifyChange) and settings.ts (updateSettingsForSource).
 */
export const settingsChanged = createSignal<[source: SettingSource]>()
