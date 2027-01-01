/**
 * Startup loading of the tool pool, commands and agent definitions, plus
 * --agents JSON parsing and main-thread agent selection. Extracted from
 * main.tsx's action handler.
 */
import { feature } from 'bun:bundle'
import { setMainThreadAgentType } from '../../bootstrap/state.js'
import { getCommands } from '../../commands.js'
import type { Tools, ToolPermissionContext } from '../../Tool.js'
import {
  type AgentDefinition,
  type AgentDefinitionsResult,
  getActiveAgentsFromList,
  getAgentDefinitionsWithOverrides,
  parseAgentsFromJson,
} from '../../tools/AgentTool/loadAgentsDir.js'
import { getTools } from '../../tools.js'
import type { Command } from '../../types/command.js'
import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import { safeParseJSON } from '../json.js'
import { logError } from '../log.js'

export async function loadStartupToolsAndAgents({
  cwd,
  toolPermissionContext,
  applyCoordinatorFilter,
  agentsJson,
  agentSetting,
  commandsPromise,
  agentDefsPromise,
  onToolsLoaded,
}: {
  cwd: string
  toolPermissionContext: ToolPermissionContext
  applyCoordinatorFilter?: boolean
  agentsJson?: string
  agentSetting?: string
  commandsPromise?: Promise<Command[]> | null
  agentDefsPromise?: Promise<AgentDefinitionsResult> | null
  onToolsLoaded?: () => void
}): Promise<{
  tools: Tools
  commands: Command[]
  agentDefinitions: AgentDefinitionsResult
  mainThreadAgentDefinition: AgentDefinition | undefined
  cliAgents: AgentDefinition[]
}> {
  let tools = getTools(toolPermissionContext)

  // Apply coordinator mode tool filtering for headless path
  // (mirrors useMergedTools.ts filtering for REPL/interactive path)
  if (
    feature('COORDINATOR_MODE') &&
    isEnvTruthy(process.env.CLAUDE_CODE_COORDINATOR_MODE)
  ) {
    const { applyCoordinatorToolFilter } = await import('../toolPool.js')
    tools = applyCoordinatorToolFilter(tools)
  }

  onToolsLoaded?.()

  commandsPromise?.catch(() => {})
  agentDefsPromise?.catch(() => {})
  // Join the promises kicked before setup() (or start fresh if
  // worktreeEnabled gated the early kick). Both memoized by cwd.
  const [commands, agentDefinitionsResult] = await Promise.all([
    commandsPromise ?? getCommands(cwd),
    agentDefsPromise ?? getAgentDefinitionsWithOverrides(cwd),
  ])

  // Parse CLI agents if provided via --agents flag
  let cliAgents: AgentDefinition[] = []
  if (agentsJson) {
    try {
      const parsedAgents = safeParseJSON(agentsJson)
      if (parsedAgents) {
        cliAgents = parseAgentsFromJson(parsedAgents, 'flagSettings')
      }
    } catch (error) {
      logError(error)
    }
  }

  // Merge CLI agents with existing ones
  const allAgents = [...agentDefinitionsResult.allAgents, ...cliAgents]
  const agentDefinitions = {
    ...agentDefinitionsResult,
    allAgents,
    activeAgents: getActiveAgentsFromList(allAgents),
  }

  // Look up main thread agent from the CLI flag
  const mainThreadAgentDefinition = findStartupAgent(
    agentDefinitions.activeAgents,
    agentSetting,
  )

  // Store the main thread agent type in bootstrap state so hooks can access it
  setMainThreadAgentType(mainThreadAgentDefinition?.agentType)

  return {
    tools,
    commands,
    agentDefinitions,
    mainThreadAgentDefinition,
    cliAgents,
  }
}

export function findStartupAgent(
  activeAgents: AgentDefinition[],
  agentType: string | undefined,
): AgentDefinition | undefined {
  if (!agentType) {
    return undefined
  }
  // A name without its prefix also matches an agent named `<prefix>:<name>`
  const agent =
    activeAgents.find(a => a.agentType === agentType) ??
    activeAgents.find(a => a.agentType.endsWith(`:${agentType}`))
  if (!agent) {
    logForDebugging(
      `Warning: agent "${agentType}" not found. ` +
        `Available agents: ${activeAgents.map(a => a.agentType).join(', ')}. ` +
        `Using default behavior.`,
    )
  }
  return agent
}
