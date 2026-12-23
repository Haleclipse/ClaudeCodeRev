import type { ToolUseContext } from '../Tool.js'
import { type AgentId, asAgentId } from '../types/ids.js'
import { getTeammateContext } from './teammateContext.js'

/**
 * The agent making the call: the subagent's own id, else the in-process
 * teammate's. Undefined means the main session.
 */
export function getCurrentAgentId(
  context: ToolUseContext,
): AgentId | undefined {
  if (context.agentId) return context.agentId
  const teammate = getTeammateContext()
  return teammate ? asAgentId(teammate.agentId) : undefined
}

/** The main session can act on any task; an agent only on the ones it owns. */
export function canAgentAccessTask(
  callerAgentId: AgentId | undefined,
  ownerAgentId: AgentId | undefined,
): boolean {
  if (callerAgentId === undefined) return true
  return callerAgentId === ownerAgentId
}

/** Name of the agent in messages; undefined is the main session. */
export function getAgentDisplayName(agentId: string | undefined): string {
  return agentId ?? 'main session'
}
