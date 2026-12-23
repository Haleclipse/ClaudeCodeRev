import type { AgentDefinition } from '../loadAgentsDir.js'
import { CLAUDE_AGENT } from './claudeAgent.js'

// The `{name, description, initialPrompt}` entry for an agent definition
function toFleetViewAgentEntry(agent: AgentDefinition) {
  return {
    name: agent.agentType,
    description: agent.whenToUse,
    initialPrompt: agent.initialPrompt,
  }
}

export const FLEET_VIEW_DEFAULT_AGENT = toFleetViewAgentEntry(CLAUDE_AGENT)
