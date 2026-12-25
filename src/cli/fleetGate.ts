// Runtime gates for the background-session ("agents fleet") surfaces: the
// `claude agents` view, `--bg`, the session subcommands, `/background`,
// `/stop` and left-arrow on an empty prompt.
import { getIsRemoteMode } from '../bootstrap/state.js'
import {
  getFeatureValue_CACHED_MAY_BE_STALE,
  hasGrowthBookCachedValue,
  hasGrowthBookEnvOverride,
  initializeGrowthBook,
} from '../services/analytics/growthbook.js'
import { getSessionSettingsCache } from '../utils/settings/settingsCache.js'
import { withTimeout } from '../utils/sleep.js'
import { capitalize } from '../utils/stringUtils.js'
import { isBackgroundAgentsDisabled } from './fleetOptOut.js'

export function isAgentsFleetEnabled(): boolean {
  return (
    !isBackgroundAgentsDisabled() &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_slate_meadow', false)
  )
}

/**
 * Get the inputs of `isAgentsFleetEnabled` ready: load the settings and, unless
 * the answer is already known and `tengu_quiet_harbor` is cached too, give
 * GrowthBook up to 1500ms to initialize.
 */
export async function ensureFleetGateHydrated(): Promise<void> {
  if (getSessionSettingsCache() === null) {
    const { getSettingsWithErrors } = await import(
      '../utils/settings/settings.js'
    )
    getSettingsWithErrors()
  }
  if (
    isBackgroundAgentsDisabled() ||
    hasGrowthBookEnvOverride('tengu_slate_meadow') ||
    (hasGrowthBookCachedValue('tengu_slate_meadow') &&
      hasGrowthBookCachedValue('tengu_quiet_harbor'))
  ) {
    return
  }
  await withTimeout(
    initializeGrowthBook(),
    1500,
    'gb-before-fleet-gate',
  ).catch(() => {})
}

export function isFgLeftArrowAgentsAvailable(): boolean {
  return (
    isAgentsFleetEnabled() &&
    !getIsRemoteMode() &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_fg_left_arrow_agents', false)
  )
}

export function isDaemonCliEnabled(): boolean {
  return isAgentsFleetEnabled()
}

/**
 * The `daemon list / scheduled / assistant / remote-control` subcommands, their
 * help section, `/daemon` and the configured workers other than the heartbeat
 * are off; `daemon hub` shows the status instead.
 */
export function isDaemonWorkerRegistryEnabled(): boolean {
  return false
}

export function isDaemonServiceInstallEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_amber_anchor', false)
}

/** A supervisor running as a service stops and uninstalls itself when set. */
export function isDaemonServiceRecalled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_copper_lantern', false)
}

/** `daemonColdStart` when neither the environment nor the settings set it. */
export function daemonColdStartGbDefault(): 'ask' | 'transient' {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_quiet_harbor', false)
    ? 'ask'
    : 'transient'
}

/** What messages call the supervisor. */
export function bgSupervisorNoun(): 'daemon' | 'background service' {
  return isDaemonServiceInstallEnabled() ? 'daemon' : 'background service'
}

export function bgSupervisorNounCap(): string {
  return capitalize(bgSupervisorNoun())
}

/** Suffix pointing at the daemon subcommand, for service error messages. */
export function daemonHint(command: string): string {
  return isDaemonCliEnabled() ? ` — run 'claude daemon ${command}'` : ''
}

export function fleetGateRejected(command: string): never {
  process.stderr.write(
    typeof Bun === 'undefined'
      ? "Background sessions need the native Claude Code build.\nRun 'claude install' to switch.\n"
      : `'${command}' is not enabled. If this is unexpected, retry in a moment.\n`,
  )
  process.exit(1)
}
