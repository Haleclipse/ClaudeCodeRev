import { isDecstbmSupported } from '../ink/terminal.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import {
  isFullscreenEnvEnabled,
  isTmuxControlMode,
} from '../utils/fullscreen.js'

let cached: boolean | undefined

/**
 * Whether to lay the REPL out in the main screen with a DECSTBM scroll region
 * and a pinned bottom (InlineViewport). Resolved once per process.
 */
export function isInlineViewportEnabled(): boolean {
  if (cached !== undefined) return cached
  if (!process.stdout.isTTY) return (cached = false)
  if (isTmuxControlMode()) return (cached = false)
  if (!isDecstbmSupported()) return (cached = false)
  // Fullscreen (alt-screen) mode has its own layout.
  if (isFullscreenEnvEnabled()) return (cached = false)
  if (isEnvTruthy(process.env.CLAUDE_CODE_DECSTBM)) return (cached = true)
  cached = getFeatureValue_CACHED_MAY_BE_STALE('tengu_marlin_porch', false)
  return cached
}
