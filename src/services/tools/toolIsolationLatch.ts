import type { Tool, Tools, ToolUseContext } from '../../Tool.js'
import { LIST_MCP_RESOURCES_TOOL_NAME } from '../../tools/ListMcpResourcesTool/prompt.js'
import { READ_MCP_RESOURCE_TOOL_NAME } from '../../tools/ReadMcpResourceTool/prompt.js'
import { WEB_FETCH_TOOL_NAME } from '../../tools/WebFetchTool/prompt.js'
import { WEB_SEARCH_TOOL_NAME } from '../../tools/WebSearchTool/prompt.js'
import type { Message } from '../../types/message.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { getMcpServerNameForTool } from '../mcp/mcpToolName.js'
import { normalizeNameForMCP } from '../mcp/normalization.js'
import { isPolicyEnforced } from '../policyLimits/index.js'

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

export function createIsolationLatch(
  initial: IsolationLatchKind | null = null,
): IsolationLatch {
  return { current: initial }
}

const NO_ISOLATION_DECISION: IsolationDecision = {
  denyMessage: null,
  classifiedAs: null,
  activeLatch: null,
}

function isToolIsolationEnabled(): boolean {
  return (
    getFeatureValue_CACHED_MAY_BE_STALE(ISOLATION_FLAG, false) &&
    isPolicyEnforced(ISOLATION_POLICY)
  )
}

function classifyToolForIsolation(
  toolName: string,
  serverName: string | undefined,
): IsolationLatchKind | null {
  if (toolName === WEB_SEARCH_TOOL_NAME || toolName === WEB_FETCH_TOOL_NAME) {
    return 'web'
  }
  if (
    toolName === READ_MCP_RESOURCE_TOOL_NAME ||
    toolName === LIST_MCP_RESOURCES_TOOL_NAME
  ) {
    return 'connectors'
  }
  if (
    serverName &&
    !ISOLATION_EXEMPT_MCP_SERVERS.has(normalizeNameForMCP(serverName))
  ) {
    return 'connectors'
  }
  return null
}

function classifyTool(tool: Tool): IsolationLatchKind | null {
  return classifyToolForIsolation(tool.name, getMcpServerNameForTool(tool))
}

/**
 * Latch value for a restored conversation: the kind of the first web or
 * connector tool_use in it. Only the feature flag is checked here; whether the
 * latch is enforced is decided at tool use.
 */
export function restoreIsolationLatch(
  messages: Message[],
  tools: Tools,
): IsolationLatchKind | null {
  if (!getFeatureValue_CACHED_MAY_BE_STALE(ISOLATION_FLAG, false)) return null
  const toolsByName = new Map(tools.map(t => [t.name, t]))
  for (const message of messages) {
    if (message.type !== 'assistant') continue
    const content = message.message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block.type !== 'tool_use') continue
      const tool = toolsByName.get(block.name)
      const kind = tool
        ? classifyTool(tool)
        : classifyToolForIsolation(
            block.name,
            block.name.startsWith('mcp__')
              ? block.name.split('__')[1]
              : undefined,
          )
      if (kind !== null) return kind
    }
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
  const kind = classifyTool(tool)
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
