import { CLAUDE_AGENT } from '../tools/AgentTool/built-in/claudeAgent.js'
import type { AgentDefinition } from '../tools/AgentTool/loadAgentsDir.js'

// The `{name, description, initialPrompt}` entry for an agent definition
function toFleetViewAgentEntry(agent: AgentDefinition) {
  return {
    name: agent.agentType,
    description: agent.whenToUse,
    initialPrompt: agent.initialPrompt,
  }
}

export const FLEET_VIEW_DEFAULT_AGENT = toFleetViewAgentEntry(CLAUDE_AGENT)
