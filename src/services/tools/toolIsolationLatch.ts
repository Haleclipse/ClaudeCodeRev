import type { Tool, ToolUseContext } from '../../Tool.js'
import { LIST_MCP_RESOURCES_TOOL_NAME } from '../../tools/ListMcpResourcesTool/prompt.js'
import { READ_MCP_RESOURCE_TOOL_NAME } from '../../tools/ReadMcpResourceTool/prompt.js'
import { WEB_FETCH_TOOL_NAME } from '../../tools/WebFetchTool/prompt.js'
import { WEB_SEARCH_TOOL_NAME } from '../../tools/WebSearchTool/prompt.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { getMcpServerNameForTool } from '../mcp/mcpToolName.js'
import { normalizeNameForMCP } from '../mcp/normalization.js'
import { isPolicyExplicitlyAllowed } from '../policyLimits/index.js'

/**
 * Web search / connector isolation: under the organization policy, a session
 * that has used web tools may no longer use connectors, and vice versa.
 */
export type IsolationLatchKind = 'web' | 'connectors'

export type IsolationLatch = { current: IsolationLatchKind | null }

export type IsolationDecision =
  | {
      denyMessage: string
      classifiedAs: IsolationLatchKind
      activeLatch: IsolationLatchKind
    }
  | {
      denyMessage: null
      classifiedAs: IsolationLatchKind | null
      activeLatch: IsolationLatchKind | null
    }

const ISOLATION_POLICY = 'enforce_web_search_mcp_isolation'
const ISOLATION_FLAG = 'tengu_doorbell_agave'

/** MCP servers that do not count as connectors */
const ISOLATION_EXEMPT_MCP_SERVERS = new Set([
  'cowork',
  'workspace',
  'session-info',
  'mcp-registry',
  'plugins',
  'scheduled-tasks',
  'dispatch',
  'ide',
])

const NO_ISOLATION_DECISION: IsolationDecision = {
  denyMessage: null,
  classifiedAs: null,
  activeLatch: null,
}

export function createIsolationLatch(): IsolationLatch {
  return { current: null }
}

function isToolIsolationEnabled(): boolean {
  return (
    getFeatureValue_CACHED_MAY_BE_STALE(ISOLATION_FLAG, false) &&
    isPolicyExplicitlyAllowed(ISOLATION_POLICY)
  )
}

function classifyToolForIsolation(tool: Tool): IsolationLatchKind | null {
  if (
    tool.name === WEB_SEARCH_TOOL_NAME ||
    tool.name === WEB_FETCH_TOOL_NAME
  ) {
    return 'web'
  }
  if (
    tool.name === READ_MCP_RESOURCE_TOOL_NAME ||
    tool.name === LIST_MCP_RESOURCES_TOOL_NAME
  ) {
    return 'connectors'
  }
  const serverName = getMcpServerNameForTool(tool)
  if (
    serverName &&
    !ISOLATION_EXEMPT_MCP_SERVERS.has(normalizeNameForMCP(serverName))
  ) {
    return 'connectors'
  }
  return null
}

function getIsolationDenyMessage(activeLatch: IsolationLatchKind): string {
  return activeLatch === 'web'
    ? "Connectors are unavailable in this session under your organization's web search / connector isolation policy. Start a new session to use connectors."
    : "Web search is unavailable in this session under your organization's web search / connector isolation policy. Start a new session to use web search."
}

/**
 * Decide whether a tool call is allowed under isolation, latching the session
 * to the first kind of tool that is used.
 */
export function checkToolIsolationLatch(
  tool: Tool,
  context: ToolUseContext,
): IsolationDecision {
  const latch = context.isolationLatch
  if (!latch || !isToolIsolationEnabled()) {
    return NO_ISOLATION_DECISION
  }
  const kind = classifyToolForIsolation(tool)
  if (!kind) {
    return NO_ISOLATION_DECISION
  }
  const activeLatch = latch.current
  if (activeLatch && activeLatch !== kind) {
    return {
      denyMessage: getIsolationDenyMessage(activeLatch),
      classifiedAs: kind,
      activeLatch,
    }
  }
  if (!activeLatch) {
    latch.current = kind
  }
  return { denyMessage: null, classifiedAs: kind, activeLatch: kind }
}
