// Runtime gates for the background-session ("agents fleet") surfaces: the
// `claude agents` view, `--bg`, the session subcommands, `/background`,
// `/stop` and left-arrow on an empty prompt.
import {
  getFeatureValue_CACHED_MAY_BE_STALE,
  initializeGrowthBook,
} from '../services/analytics/growthbook.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { getSessionSettingsCache } from '../utils/settings/settingsCache.js'
import { capitalize } from '../utils/stringUtils.js'
import {
  getBackgroundAgentsDisabledReason,
  isBackgroundAgentsDisabled,
} from './fleetOptOut.js'

export function isAgentsFleetEnabled(): boolean {
  return !isBackgroundAgentsDisabled()
}

/**
 * Get the inputs of `isAgentsFleetEnabled` ready: load the settings, then start
 * GrowthBook without waiting for it.
 */
export async function ensureFleetGateHydrated(): Promise<void> {
  if (getSessionSettingsCache() === null) {
    const { getSettingsWithErrors } = await import(
      '../utils/settings/settings.js'
    )
    getSettingsWithErrors()
  }
  void initializeGrowthBook().catch(() => {})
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

export function fleetGateRejected(command: string, reason?: string): never {
  const detail =
    reason ??
    getBackgroundAgentsDisabledReason() ??
    'is not available in this environment'
  process.stderr.write(`'${command}' ${detail}.\n`)
  process.exit(1)
}

/** Set on the agents view's relaunch of itself. */
export const AGENT_VIEW_RELAUNCH_ENV_KEY = 'CLAUDE_CODE_AGENT_VIEW_RELAUNCH'

/** Whether this process is such a relaunch; the variable is removed. */
export function consumeAgentViewRelaunchMarker(): boolean {
  const relaunched = isEnvTruthy(process.env[AGENT_VIEW_RELAUNCH_ENV_KEY])
  delete process.env[AGENT_VIEW_RELAUNCH_ENV_KEY]
  return relaunched
}
