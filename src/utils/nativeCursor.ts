import { isInlineViewportEnabled } from '../decstbm/isInlineViewportEnabled.js'
// Side-effect import; no visible usage.
import '../services/analytics/growthbook.js'
import { isEnvTruthy } from './envUtils.js'

let cachedEnabled: boolean | undefined

/**
 * Whether to use the terminal's own cursor in place of a painted
 * inverse-video one: on in accessibility mode, or with
 * CLAUDE_CODE_NATIVE_CURSOR outside the inline viewport. Cached for the
 * process.
 */
export function isNativeCursorEnabled(): boolean {
  if (cachedEnabled !== undefined) return cachedEnabled
  if (isEnvTruthy(process.env.CLAUDE_CODE_ACCESSIBILITY)) {
    return (cachedEnabled = true)
  }
  if (isEnvTruthy(process.env.CLAUDE_CODE_NATIVE_CURSOR)) {
    return (cachedEnabled = !isInlineViewportEnabled())
  }
  return (cachedEnabled = false)
}
