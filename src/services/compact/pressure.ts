// Tokens kept free below the context window: auto-compact triggers
// AUTOCOMPACT_BUFFER_TOKENS short of the effective window, and requests are
// blocked MANUAL_COMPACT_BUFFER_TOKENS short of the hard window
export const AUTOCOMPACT_BUFFER_TOKENS = 13_000
export const MANUAL_COMPACT_BUFFER_TOKENS = 3_000
// Share of the window reactive precompute keeps free, unless
// tengu_amber_rokovoko says otherwise
export const DEFAULT_PRECOMPUTE_BUFFER_FRACTION = 0.2
// Nothing reads it and the bundle drops it; a top-level value like this is why
// the module has an (empty) init
const UNUSED_LEVELS: string[] = []

export type ContextPressureConfig = {
  enabled: boolean
  precomputeBufferFraction: number
  testPctOverride: number | undefined
  testBlockingOverride: number | undefined
}

// pctLeft is measured against the auto-compact threshold while auto-compact is
// enabled, against the effective window otherwise
export type ContextPressure =
  | { level: 'ok'; pctLeft?: undefined }
  | { level: 'blocked' | 'compact' | 'warn'; pctLeft: number }

export function getAutoCompactThreshold(
  effectiveWindow: number,
  config: ContextPressureConfig,
): number {
  const autocompactThreshold = effectiveWindow - AUTOCOMPACT_BUFFER_TOKENS

  // Override for easier testing of autocompact
  const percent = config.testPctOverride
  if (
    percent !== undefined &&
    !isNaN(percent) &&
    percent > 0 &&
    percent <= 100
  ) {
    return Math.min(
      Math.floor(effectiveWindow * (percent / 100)),
      autocompactThreshold,
    )
  }

  return autocompactThreshold
}

// Where reactive compaction starts the precomputed summary: the precompute
// buffer fraction of the window short of it, or the auto-compact threshold
// where that is lower
export function getReactivePrecomputeThreshold(
  effectiveWindow: number,
  config: ContextPressureConfig,
): number {
  return Math.min(
    effectiveWindow -
      Math.round(effectiveWindow * config.precomputeBufferFraction),
    getAutoCompactThreshold(effectiveWindow, config),
  )
}

// hardWindow is what requests are blocked against; the compact and warning
// thresholds stay relative to effectiveWindow
export function getContextPressure(
  tokenUsage: number,
  effectiveWindow: number,
  config: ContextPressureConfig,
  hardWindow: number = effectiveWindow,
): ContextPressure {
  const autoCompactThreshold = getAutoCompactThreshold(effectiveWindow, config)
  const threshold = config.enabled ? autoCompactThreshold : effectiveWindow
  const warningThreshold = threshold - 20_000

  // Allow override for testing
  const blockingOverride = config.testBlockingOverride
  const blockingLimit =
    blockingOverride !== undefined &&
    !isNaN(blockingOverride) &&
    blockingOverride > 0
      ? blockingOverride
      : hardWindow - MANUAL_COMPACT_BUFFER_TOKENS

  const pctLeft = Math.max(
    0,
    Math.round(((threshold - tokenUsage) / threshold) * 100),
  )

  if (tokenUsage >= blockingLimit) {
    return { level: 'blocked', pctLeft }
  }
  if (config.enabled && tokenUsage >= autoCompactThreshold) {
    return { level: 'compact', pctLeft }
  }
  if (tokenUsage >= warningThreshold) {
    return { level: 'warn', pctLeft }
  }
  return { level: 'ok' }
}
