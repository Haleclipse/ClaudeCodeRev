import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { isRunningWithBun } from '../../utils/bundledMode.js'
import { isEnvDefinedFalsy, isEnvTruthy } from '../../utils/envUtils.js'
import { BASH_TOOL_NAME } from '../BashTool/toolName.js'
import { FILE_READ_TOOL_NAME } from '../FileReadTool/prompt.js'
import { GLOB_TOOL_NAME } from '../GlobTool/prompt.js'
import { GREP_TOOL_NAME } from '../GrepTool/prompt.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from '../NotebookEditTool/constants.js'
import { POWERSHELL_TOOL_NAME } from '../PowerShellTool/toolName.js'

export const REPL_TOOL_NAME = 'REPL'

// Context key of the main thread in AppState.replContexts
export const REPL_MAIN_CONTEXT_ID = 'main'

export function getReplVariant(): string | undefined {
  return process.env.CLAUDE_REPL_VARIANT
}

/** Whether the given agent (default: main thread) already has a REPL VM context. */
export function hasReplContext(
  replContexts: { [agentId: string]: unknown } | undefined,
  agentId?: string,
): boolean {
  return (replContexts ?? {})[agentId ?? REPL_MAIN_CONTEXT_ID] !== undefined
}

/**
 * REPL mode requires a Bun runtime. CLAUDE_CODE_REPL overrides in both
 * directions (falsy: off, truthy: on). Otherwise it is decided by the
 * tengu_slate_harbor flag (default off), and only for the interactive CLI
 * and remote entrypoints.
 *
 * SDK entrypoints (sdk-ts, sdk-py, sdk-cli) are NOT defaulted on — SDK
 * consumers script direct tool calls (Bash, Read, etc.) and REPL mode
 * hides those tools.
 */
export function isReplModeEnabled(): boolean {
  if (!isRunningWithBun()) return false
  if (isEnvDefinedFalsy(process.env.CLAUDE_CODE_REPL)) return false
  if (isEnvTruthy(process.env.CLAUDE_CODE_REPL)) return true
  const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT
  if (entrypoint === 'cli' || entrypoint === 'remote') {
    return getFeatureValue_CACHED_MAY_BE_STALE('tengu_slate_harbor', false)
  }
  return false
}

/**
 * Tools that are only accessible via REPL when REPL mode is enabled.
 * When REPL mode is on, these tools are hidden from Claude's direct use,
 * forcing Claude to use REPL for batch operations.
 */
export const REPL_ONLY_TOOLS = new Set([
  FILE_READ_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  BASH_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
])
