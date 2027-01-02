/**
 * How long the startup phases of a remote (CLAUDE_CODE_REMOTE) session took.
 * The timings are reported once, on the first system/init message.
 */
import { isEnvTruthy } from '../envUtils.js'

type StartupPhase =
  | 'first_message_read_ms'
  | 'hooks_init_ms'
  | 'mcp_connect_ms'
  | 'mcp_prewait_ms'
  | 'node_boot_ms'
  | 'plugin_install_ms'
  | 'plugin_mcp_reconcile_ms'
  | 'settings_load_ms'
  | 'skills_load_ms'
  | 'spawn_to_exec_ms'

const phases: Partial<Record<StartupPhase, number>> = {}
let warmSpareClaimed = false
let sent = false

export function recordRemoteStartupPhase(
  phase: StartupPhase,
  ms: number,
): void {
  if (sent) return
  phases[phase] = Math.round(ms)
}

/**
 * Records the time from the host's spawn timestamp (CCR_SPAWN_TIMESTAMP_MS) to
 * the start of this process.
 */
export function recordSpawnToExecPhase(): void {
  const spawnedAt = Number.parseInt(
    process.env.CCR_SPAWN_TIMESTAMP_MS ?? '',
    10,
  )
  if (!Number.isFinite(spawnedAt)) return
  recordRemoteStartupPhase(
    'spawn_to_exec_ms',
    Date.now() - process.uptime() * 1000 - spawnedAt,
  )
}

/** Notes that this session was claimed from a warm spare process. */
export function markWarmSpareClaimed(): void {
  warmSpareClaimed = true
}

/** The recorded timings, returned at most once and only in remote sessions. */
export function takeRemoteStartupTiming():
  | {
      entrypoint: string
      warm_spare_claimed: boolean
      phases: Partial<Record<StartupPhase, number>>
    }
  | undefined {
  if (!isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)) return
  if (sent || Object.keys(phases).length === 0) return
  sent = true
  return {
    entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? 'unknown',
    warm_spare_claimed: warmSpareClaimed,
    phases: { ...phases },
  }
}
