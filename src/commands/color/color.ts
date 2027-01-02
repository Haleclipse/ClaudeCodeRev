import type { UUID } from 'crypto'
import { getSessionId } from '../../bootstrap/state.js'
import {
  getBridgeBaseUrlOverride,
  getBridgeTokenOverride,
} from '../../bridge/bridgeConfig.js'
import { getReplBridgeHandle } from '../../bridge/replBridgeHandle.js'
import { setJobColor } from '../../jobs/state.js'
import type { ToolUseContext } from '../../Tool.js'
import {
  AGENT_COLORS,
  type AgentColorName,
  getEffectiveAgentColor,
} from '../../tools/AgentTool/agentColorManager.js'
import type {
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { getTranscriptPath } from '../../utils/sessionPaths.js'
import { saveAgentColor } from '../../utils/sessionStorage.js'
import { mergeStandaloneAgentContext } from '../../utils/standaloneAgent.js'
import { isTeammate } from '../../utils/teammate.js'

const RESET_ALIASES = ['default', 'reset', 'none', 'gray', 'grey'] as const

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: ToolUseContext & LocalJSXCommandContext,
  args: string,
): Promise<null> {
  onDone(await performSetColor(args, context), { display: 'system' })
  return null
}

/**
 * Set or reset the session color and return the message to show. Without an
 * argument a random color is picked.
 */
export async function performSetColor(
  args: string,
  context: ToolUseContext & LocalJSXCommandContext,
): Promise<string> {
  // Teammates cannot set their own color
  if (isTeammate()) {
    return 'Cannot set color: This session is a swarm teammate. Teammate colors are assigned by the team leader.'
  }

  const arg = args?.trim() ?? ''
  const colorArg =
    arg === ''
      ? AGENT_COLORS[Math.floor(Math.random() * AGENT_COLORS.length)]!
      : arg.toLowerCase()

  // Handle reset to default (gray)
  const isReset = RESET_ALIASES.includes(
    colorArg as (typeof RESET_ALIASES)[number],
  )
  if (!isReset && !AGENT_COLORS.includes(colorArg as AgentColorName)) {
    const colorList = AGENT_COLORS.join(', ')
    return `Invalid color "${colorArg}". Available colors: ${colorList}, default`
  }

  const sessionId = getSessionId() as UUID
  const fullPath = getTranscriptPath()
  // Use "default" sentinel (not empty string) so truthiness guards
  // in sessionStorage.ts persist the reset across session restarts
  const savedColor = isReset ? 'default' : colorArg

  const color = isReset ? undefined : (colorArg as AgentColorName)

  // Save to transcript for persistence across sessions
  await saveAgentColor(sessionId, savedColor, fullPath)

  // Update AppState for immediate effect
  context.setAppState(prev => mergeStandaloneAgentContext(prev, { color }))

  // Record the color the session now shows (the agent definition's after a
  // reset) on the background job, if this session has one
  const appState = context.getAppState()
  const agentDefinition = appState.agent
    ? appState.agentDefinitions.activeAgents.find(
        a => a.agentType === appState.agent,
      )
    : undefined
  void setJobColor(
    sessionId,
    getEffectiveAgentColor({
      userOverride: color,
      agentDefinitionColor: agentDefinition?.color,
    }),
  )

  syncColorToBridge(savedColor)
  return isReset
    ? 'Session color reset to default'
    : `Session color set to: ${colorArg}`
}

// With Remote Control connected, push the color to the session on claude.ai
// (best-effort, non-blocking).
function syncColorToBridge(color: string): void {
  const bridgeSessionId = getReplBridgeHandle()?.bridgeSessionId
  if (!bridgeSessionId) return
  const tokenOverride = getBridgeTokenOverride()
  void import('../../bridge/createSession.js').then(
    ({ updateBridgeSessionColorTag }) =>
      updateBridgeSessionColorTag(bridgeSessionId, color, AGENT_COLORS, {
        baseUrl: getBridgeBaseUrlOverride(),
        getAccessToken: tokenOverride ? () => tokenOverride : undefined,
      }).catch(() => {}),
  )
}
