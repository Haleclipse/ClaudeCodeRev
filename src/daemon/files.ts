import { join } from 'path'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'

/** Default configuration of `claude daemon`: `<config home>/daemon.json`. */
export function getDaemonConfigPath(): string {
  return join(getClaudeConfigHomeDir(), 'daemon.json')
}

/** Default log of `claude daemon`: `<config home>/daemon.log`. */
export function getDaemonLogPath(): string {
  return join(getClaudeConfigHomeDir(), 'daemon.log')
}
