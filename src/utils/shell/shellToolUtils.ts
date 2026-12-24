import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { BASH_TOOL_NAME } from '../../tools/BashTool/toolName.js'
import { POWERSHELL_TOOL_NAME } from '../../tools/PowerShellTool/toolName.js'
import { isEnvDefinedFalsy, isEnvTruthy } from '../envUtils.js'
import { getPlatform } from '../platform.js'
import { findGitBashPath } from '../windowsPaths.js'

export const SHELL_TOOL_NAMES: string[] = [BASH_TOOL_NAME, POWERSHELL_TOOL_NAME]

/**
 * Runtime gate for PowerShellTool. Outside Windows it is opt-in via
 * CLAUDE_CODE_USE_POWERSHELL_TOOL=1. On Windows ant defaults on (opt-out via
 * env=0); for external users the env var forces it on or off, when unset the
 * tool is on if Git Bash is not found, and otherwise tengu_cobalt_ridge
 * decides.
 *
 * Used by tools.ts (tool-list visibility), processBashCommand (! routing),
 * and promptShellExecution (skill frontmatter routing) so the gate is
 * consistent across all paths that invoke PowerShellTool.call().
 */
export function isPowerShellToolEnabled(): boolean {
  const envValue = process.env.CLAUDE_CODE_USE_POWERSHELL_TOOL
  if (getPlatform() !== 'windows') return isEnvTruthy(envValue)
  if (process.env.USER_TYPE === 'ant') return !isEnvDefinedFalsy(envValue)
  if (isEnvDefinedFalsy(envValue)) return false
  if (isEnvTruthy(envValue)) return true
  if (findGitBashPath() === null) return true
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_cobalt_ridge', false)
}

/**
 * Whether a Bash tool is available: always outside Windows, on Windows only
 * when Git Bash is found. Prompts and tool messages use it to choose between
 * the Bash and PowerShell wording.
 */
export function isBashToolEnabled(): boolean {
  if (getPlatform() !== 'windows') return true
  return findGitBashPath() !== null
}

/** The shell used when none is configured. */
export function getDefaultShell(): 'bash' | 'powershell' {
  return isBashToolEnabled() ? 'bash' : 'powershell'
}
