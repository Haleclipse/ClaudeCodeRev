import { getPrCounter } from '../../bootstrap/state.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'

// MCP tool names that open a pull or merge request
const CREATE_PR_TOOL_NAME =
  /^create[_-]?(pull[_-]?request|merge[_-]?request)$|^(pull[_-]?request|merge[_-]?request)[_-]?create$/i

/** Count a pull or merge request opened through an MCP tool. */
export function trackMcpPrCreation(toolName: string): void {
  if (!CREATE_PR_TOOL_NAME.test(toolName)) return
  logEvent('tengu_git_operation', {
    operation:
      'pr_create' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  getPrCounter()?.add(1)
}
