// Runtime gates for the background-session ("agents fleet") surfaces: the
// `claude agents` view, `--bg`, the session subcommands, `/background`,
// `/stop` and left-arrow on an empty prompt.
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { isEssentialTrafficOnly } from '../utils/privacyLevel.js'

/** Whether requests go to a third-party provider. */
function isThirdPartyProvider(): boolean {
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_ANTHROPIC_AWS) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_MANTLE)
  )
}

export function isAgentsFleetEnabled(): boolean {
  return (
    !isThirdPartyProvider() &&
    !isEssentialTrafficOnly() &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_slate_meadow', false)
  )
}

export function isFgLeftArrowAgentsAvailable(): boolean {
  return (
    isAgentsFleetEnabled() &&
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

/** `daemonColdStart` when neither the environment nor the settings set it. */
export function daemonColdStartGbDefault(): 'ask' | 'transient' {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_quiet_harbor', false)
    ? 'ask'
    : 'transient'
}

/** Suffix pointing at the daemon subcommand, for service error messages. */
export function daemonHint(command: string): string {
  return isDaemonCliEnabled() ? ` — run 'claude daemon ${command}'` : ''
}

export function fleetGateRejected(command: string): never {
  process.stderr.write(`'${command}' is not available in this release.\n`)
  process.exit(1)
}
