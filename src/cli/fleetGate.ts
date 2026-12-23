// Runtime gates for the background-session ("agents fleet") surfaces: the
// `claude agents` view, `--bg`, the session subcommands, `/background`,
// `/stop` and left-arrow on an empty prompt.
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'

export function isAgentsFleetEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_slate_meadow', false)
}

export function isFgLeftArrowAgentsAvailable(): boolean {
  return (
    isAgentsFleetEnabled() &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_fg_left_arrow_agents', false)
  )
}

export function isDaemonCliEnabled(): boolean {
  return false
}

/** Suffix pointing at the daemon subcommand, for service error messages. */
export function daemonHint(command: string): string {
  return isDaemonCliEnabled() ? ` — run 'claude daemon ${command}'` : ''
}

export function fleetGateRejected(command: string): never {
  process.stderr.write(`'${command}' is not available in this release.\n`)
  process.exit(1)
}
