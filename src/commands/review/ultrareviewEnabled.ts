import { getIsRemoteMode } from '../../bootstrap/state.js'
import { hasBridgeEntitlement } from '../../bridge/bridgeEnabled.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'

export function getUltrareviewConfig(): Record<string, unknown> | null {
  return getFeatureValue_CACHED_MAY_BE_STALE<Record<string, unknown> | null>(
    'tengu_review_bughunter_config',
    null,
  )
}

/**
 * Cost note shown in the /ultrareview description and confirm dialog.
 * Server-controlled via tengu_review_bughunter_config.cost_note.
 */
export function getUltrareviewCostNote(): string {
  const note = getUltrareviewConfig()?.cost_note
  return typeof note === 'string' && note.length > 0 ? note : '$10-$20'
}

/**
 * Duration note shown in the /ultrareview description and confirm dialog.
 * Server-controlled via tengu_review_bughunter_config.duration_note.
 */
export function getUltrareviewDurationNote(): string {
  const note = getUltrareviewConfig()?.duration_note
  return typeof note === 'string' && note.length > 0 ? note : '~10–20 min'
}

export function getUltrareviewModel(): string | undefined {
  const model = getUltrareviewConfig()?.model
  return typeof model === 'string' && model.length > 0 ? model : undefined
}

/**
 * Runtime gate for /ultrareview. GB config's `enabled` field controls
 * visibility; the account must also be entitled to Remote Control and the
 * session must not be in remote mode — isEnabled() on the command filters it
 * from getCommands() when false, so ungated users don't see the command at
 * all.
 */
export function isUltrareviewEnabled(): boolean {
  return (
    getUltrareviewConfig()?.enabled === true &&
    hasBridgeEntitlement() &&
    !getIsRemoteMode()
  )
}
