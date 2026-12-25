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

export type IsolationLatch = {
  current: IsolationLatchKind | null
  /** Called when the latch takes a value, to record it with the session */
  onLatch?: (kind: IsolationLatchKind) => void
  /** MCP servers exempt from the latch; the built-in list when unset */
  exemptServers?: Set<string>
}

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
  onLatch?: (kind: IsolationLatchKind) => void,
): IsolationLatch {
  if (initial) onLatch?.(initial)
  return { current: initial, onLatch }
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

/** Exempt additional MCP servers on top of the current list. */
export function addIsolationExemptServers(
  latch: IsolationLatch,
  serverNames: string[],
): void {
  if (serverNames.length === 0) return
  latch.exemptServers = new Set([
    ...(latch.exemptServers ?? ISOLATION_EXEMPT_MCP_SERVERS),
    ...serverNames.map(normalizeNameForMCP),
  ])
}

function classifyToolForIsolation(
  toolName: string,
  serverName: string | undefined,
  exemptServers: Set<string>,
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
  if (serverName && !exemptServers.has(normalizeNameForMCP(serverName))) {
    return 'connectors'
  }
  return null
}

function classifyTool(
  tool: Tool,
  exemptServers = ISOLATION_EXEMPT_MCP_SERVERS,
): IsolationLatchKind | null {
  return classifyToolForIsolation(
    tool.name,
    getMcpServerNameForTool(tool),
    exemptServers,
  )
}

/**
 * Latch value for a restored conversation: the kind of the first web or
 * connector tool_use in it. Only the feature flag is checked here; whether the
 * latch is enforced is decided at tool use.
 */
export function restoreIsolationLatch(
  messages: Message[],
  tools: Tools,
  exemptServers = ISOLATION_EXEMPT_MCP_SERVERS,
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
        ? classifyTool(tool, exemptServers)
        : classifyToolForIsolation(
            block.name,
            block.name.startsWith('mcp__')
              ? block.name.split('__')[1]
              : undefined,
            exemptServers,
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
  const kind = classifyTool(tool, latch.exemptServers)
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
    latch.onLatch?.(kind)
  }
  return { denyMessage: null, classifiedAs: kind, activeLatch: kind }
}
