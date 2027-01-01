// Side-effect import; no visible usage.
import './envUtils.js'

/** Wraps the MCP tools handed to a sub-agent's tool pool; returns them as is. */
export function filterAgentMcpTools<T>(tools: T): T {
  return tools
}
