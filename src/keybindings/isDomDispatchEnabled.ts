import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'

/**
 * Whether key bindings are dispatched by KeybindingDispatcher from DOM key and
 * wheel events instead of through per-hook useInput listeners.
 */
export function isDomKeybindingDispatchEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_keybindings_dom', true)
}
