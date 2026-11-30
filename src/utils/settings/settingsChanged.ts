import { createSignal } from '../signal.js'
import type { SettingSource } from './constants.js'

/**
 * Settings-change signal emitted by settings.ts (updateSettingsForSource).
 * Each change detector subscribes to it and forwards to its own subscribers.
 */
export const settingsChanged = createSignal<[source: SettingSource]>()
