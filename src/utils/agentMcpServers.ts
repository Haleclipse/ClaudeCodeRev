import {
  doesEnterpriseMcpConfigExist,
  filterMcpServersByPolicy,
} from '../services/mcp/config.js'
import type { ScopedMcpServerConfig } from '../services/mcp/types.js'
import {
  type AgentDefinition,
  agentMcpSpecsToScopedConfigs,
} from '../tools/AgentTool/loadAgentsDir.js'

/**
 * Add the MCP servers declared in the main-thread agent's frontmatter to the
 * dynamic MCP config. Servers the user already configured win over the agent's
 * entry of the same name, and enterprise policy applies to the agent's servers.
 */
export function mergeAgentMcpServers(
  mcpServers: Record<string, ScopedMcpServerConfig>,
  agentDefinition: AgentDefinition | undefined,
  options?: {
    strictMcpConfig?: boolean
    onBlocked?: (names: string[]) => void
  },
): Record<string, ScopedMcpServerConfig> {
  if (
    !agentDefinition ||
    options?.strictMcpConfig ||
    doesEnterpriseMcpConfigExist()
  ) {
    return mcpServers
  }
  const agentServers = agentMcpSpecsToScopedConfigs(agentDefinition)
  if (Object.keys(agentServers).length === 0) return mcpServers
  const { allowed, blocked } = filterMcpServersByPolicy(agentServers)
  if (blocked.length > 0) options?.onBlocked?.(blocked)
  return { ...allowed, ...mcpServers }
}
