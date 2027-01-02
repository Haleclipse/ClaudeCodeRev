/**
 * How long the startup phases of a remote (CLAUDE_CODE_REMOTE) session took.
 * The timings are reported once, on the first system/init message.
 */
import { isEnvTruthy } from '../envUtils.js'

type StartupPhase =
  | 'first_message_read_ms'
  | 'mcp_connect_ms'
  | 'mcp_prewait_ms'
  | 'plugin_install_ms'
  | 'plugin_mcp_reconcile_ms'
  | 'skills_load_ms'

const phases: Partial<Record<StartupPhase, number>> = {}
let sent = false

export function recordRemoteStartupPhase(
  phase: StartupPhase,
  ms: number,
): void {
  if (sent) return
  phases[phase] = Math.round(ms)
}

/** The recorded timings, returned at most once and only in remote sessions. */
export function takeRemoteStartupTiming():
  | { entrypoint: string; phases: Partial<Record<StartupPhase, number>> }
  | undefined {
  if (!isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)) return
  if (sent || Object.keys(phases).length === 0) return
  sent = true
  return {
    entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? 'unknown',
    phases: { ...phases },
  }
}
