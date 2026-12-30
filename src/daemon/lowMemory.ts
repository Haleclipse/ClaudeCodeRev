// The low-memory threshold of background sessions.

import { freemem } from 'os'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { getPlatform } from '../utils/platform.js'

/**
 * Free memory in bytes below which settled workers are retired early and no
 * spare is kept; 0 on macOS, where neither applies.
 */
export function getLowMemoryThreshold(): number {
  if (getPlatform() === 'macos') return 0
  return (
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_bg_low_mem_mb', 1024) *
    1024 *
    1024
  )
}

/** Whether free memory is below the threshold. */
export function isLowMemory(): boolean {
  const threshold = getLowMemoryThreshold()
  return threshold > 0 && freemem() < threshold
}
