import { feature } from 'bun:bundle'
import { z } from 'zod/v4'
import { clearInvokedSkillsForAgent } from '../../bootstrap/state.js'
import {
  ALL_AGENT_DISALLOWED_TOOLS,
  ASYNC_AGENT_ALLOWED_TOOLS,
  CUSTOM_AGENT_DISALLOWED_TOOLS,
  IN_PROCESS_TEAMMATE_ALLOWED_TOOLS,
} from '../../constants/tools.js'
import { startAgentSummarization } from '../../services/AgentSummary/agentSummary.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { isToolDetailsLoggingEnabled } from '../../services/analytics/metadata.js'
import { clearDumpState } from '../../services/api/dumpPrompts.js'
import { isMcpTool } from '../../services/mcp/mcpToolName.js'
import type { AppState } from '../../state/AppStateStore.js'
import type {
  Tool,
  ToolPermissionContext,
  Tools,
  ToolUseContext,
} from '../../Tool.js'
import { toolMatchesName } from '../../Tool.js'
import {
  completeAgentTask as completeAsyncAgent,
  createActivityDescriptionResolver,
  createProgressTracker,
  enqueueAgentNotification,
  failAgentTask as failAsyncAgent,
  getProgressUpdate,
  getTokenCountFromTracker,
  killAsyncAgent,
  type LocalAgentTaskState,
  type ProgressTracker,
  updateAgentProgress as updateAsyncAgentProgress,
  updateProgressFromMessage,
} from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { asAgentId } from '../../types/ids.js'
import type { Message as MessageType } from '../../types/message.js'
import { isAgentSwarmsEnabled } from '../../utils/agentSwarmsEnabled.js'
import { getPermissionContext } from '../../utils/contextLayers.js'
import { logForDebugging } from '../../utils/debug.js'
import { countEditLines, EDIT_TOOL_NAMES } from '../../utils/editDiffStats.js'
import { hasEmbeddedSearchTools } from '../../utils/embeddedTools.js'
import { isInProtectedNamespace } from '../../utils/envUtils.js'
import { AbortError, errorMessage } from '../../utils/errors.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { THIRD_PARTY_NAME } from '../../utils/messageAttribution.js'
import {
  extractTextContent,
  getLastAssistantMessage,
} from '../../utils/messages.js'
import type { PermissionMode } from '../../utils/permissions/PermissionMode.js'
import { permissionRuleValueFromString } from '../../utils/permissions/permissionRuleParser.js'
import {
  buildTranscriptForClassifier,
  classifyYoloAction,
} from '../../utils/permissions/yoloClassifier.js'
import {
  isOfficialMarketplaceName,
  type ParsedPluginIdentifier,
} from '../../utils/plugins/pluginIdentifier.js'
import type { TaskRegistry } from '../../utils/task/framework.js'
import { emitTaskProgress as emitTaskProgressEvent } from '../../utils/task/sdkProgress.js'
import { isInProcessTeammate } from '../../utils/teammateContext.js'
import { logOTelEvent } from '../../utils/telemetry/events.js'
import { hashPluginId } from '../../utils/telemetry/pluginTelemetry.js'
import { getTokenCountFromUsage } from '../../utils/tokens.js'
import { BASH_TOOL_NAME } from '../BashTool/toolName.js'
import { EXIT_PLAN_MODE_V2_TOOL_NAME } from '../ExitPlanModeTool/constants.js'
import { FILE_READ_TOOL_NAME } from '../FileReadTool/prompt.js'
import { GlobTool } from '../GlobTool/GlobTool.js'
import { GLOB_TOOL_NAME } from '../GlobTool/prompt.js'
import { GrepTool } from '../GrepTool/GrepTool.js'
import { GREP_TOOL_NAME } from '../GrepTool/prompt.js'
import {
  isReplModeEnabled,
  REPL_ONLY_TOOLS,
  REPL_TOOL_NAME,
} from '../REPLTool/constants.js'
// Side-effect import; no visible usage.
import '../skillToolsEnabled.js'
import { TASK_CREATE_TOOL_NAME } from '../TaskCreateTool/constants.js'
import { TASK_GET_TOOL_NAME } from '../TaskGetTool/constants.js'
import { TASK_LIST_TOOL_NAME } from '../TaskListTool/constants.js'
import { TASK_UPDATE_TOOL_NAME } from '../TaskUpdateTool/constants.js'
import { TODO_WRITE_TOOL_NAME } from '../TodoWriteTool/constants.js'
import { AGENT_TOOL_NAME, LEGACY_AGENT_TOOL_NAME } from './constants.js'
import type { AgentDefinition } from './loadAgentsDir.js'
export type ResolvedAgentTools = {
  hasWildcard: boolean
  validTools: string[]
  invalidTools: string[]
  /** Listed tools that exist but are not available to this agent. */
  unavailableTools: string[]
  resolvedTools: Tools
  allowedAgentTypes?: string[]
}

/**
 * Whether a subagent drops the todo/task tools (tengu_shale_finch). In-process
 * teammates keep them.
 */
export function shouldStripTaskToolsForSubagent(isTeammate: boolean): boolean {
  if (isTeammate) return false
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_shale_finch', false)
}

/** Tools removed from a subagent's pool when shouldStripTaskToolsForSubagent. */
export const SUBAGENT_TASK_TOOL_NAMES = new Set([
  TODO_WRITE_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
  TASK_GET_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
])

export function filterToolsForAgent({
  tools,
  isBuiltIn,
  isAsync = false,
  permissionMode,
}: {
  tools: Tools
  isBuiltIn: boolean
  isAsync?: boolean
  permissionMode?: PermissionMode
}): Tools {
  return tools.filter(tool => {
    // Allow MCP tools for all agents
    if (isMcpTool(tool)) {
      return true
    }
    // Allow ExitPlanMode for agents in plan mode (e.g., in-process teammates)
    // This bypasses both the ALL_AGENT_DISALLOWED_TOOLS and async tool filters
    if (
      toolMatchesName(tool, EXIT_PLAN_MODE_V2_TOOL_NAME) &&
      permissionMode === 'plan'
    ) {
      return true
    }
    if (ALL_AGENT_DISALLOWED_TOOLS.has(tool.name)) {
      return false
    }
    if (!isBuiltIn && CUSTOM_AGENT_DISALLOWED_TOOLS.has(tool.name)) {
      return false
    }
    if (isAsync && !ASYNC_AGENT_ALLOWED_TOOLS.has(tool.name)) {
      if (isAgentSwarmsEnabled() && isInProcessTeammate()) {
        // Allow AgentTool for in-process teammates to spawn sync subagents.
        // Validation in AgentTool.call() prevents background agents and teammate spawning.
        if (toolMatchesName(tool, AGENT_TOOL_NAME)) {
          return true
        }
        // Allow task tools for in-process teammates to coordinate via shared task list
        if (IN_PROCESS_TEAMMATE_ALLOWED_TOOLS.has(tool.name)) {
          return true
        }
      }
      return false
    }
    return true
  })
}

/**
 * Resolves and validates agent tools against available tools
 * Handles wildcard expansion and validation in one place
 */
export function resolveAgentTools(
  agentDefinition: Pick<
    AgentDefinition,
    'tools' | 'disallowedTools' | 'source' | 'permissionMode'
  >,
  availableTools: Tools,
  isAsync = false,
  isMainThread = false,
): ResolvedAgentTools {
  const {
    tools: agentTools,
    disallowedTools,
    source,
    permissionMode,
  } = agentDefinition
  // When isMainThread is true, skip filterToolsForAgent entirely — the main
  // thread's tool pool is already properly assembled by useMergedTools(), so
  // the sub-agent disallow lists shouldn't apply.
  const filteredAvailableTools = isMainThread
    ? availableTools
    : filterToolsForAgent({
        tools: availableTools,
        isBuiltIn: source === 'built-in',
        isAsync,
        permissionMode,
      })

  // Create a set of disallowed tool names for quick lookup, and one of the
  // names disallowed outright (no rule content)
  const disallowedToolSet = new Set<string>()
  const blanketDisallowedToolSet = new Set<string>()
  for (const toolSpec of disallowedTools ?? []) {
    const { toolName, ruleContent } = permissionRuleValueFromString(toolSpec)
    disallowedToolSet.add(toolName)
    if (!ruleContent) blanketDisallowedToolSet.add(toolName)
  }

  // Filter available tools based on disallowed list
  const allowedAvailableTools = filteredAvailableTools.filter(tool => {
    if (disallowedToolSet.has(tool.name)) return false
    return true
  })

  // If tools is undefined or ['*'], allow all tools (after filtering disallowed)
  const hasWildcard =
    agentTools === undefined ||
    (agentTools.length === 1 && agentTools[0] === '*')
  if (hasWildcard) {
    return {
      hasWildcard: true,
      validTools: [],
      invalidTools: [],
      unavailableTools: [],
      resolvedTools: allowedAvailableTools,
    }
  }

  const availableToolMap = new Map<string, Tool>()
  for (const tool of allowedAvailableTools) {
    availableToolMap.set(tool.name, tool)
  }
  const allToolNames = new Set(availableTools.map(tool => tool.name))

  // REPL mode hides the primitive tools behind REPL. An agent that lists
  // e.g. Read/Bash gets REPL instead (unless REPL itself is disallowed).
  const replTool =
    isReplModeEnabled() && !disallowedToolSet.has(REPL_TOOL_NAME)
      ? availableToolMap.get(REPL_TOOL_NAME)
      : undefined
  const validTools: string[] = []
  const invalidTools: string[] = []
  const unavailableTools: string[] = []
  const resolved: Tool[] = []
  const resolvedToolsSet = new Set<Tool>()
  let allowedAgentTypes: string[] | undefined

  for (const toolSpec of agentTools) {
    // Parse the tool spec to extract the base tool name and any permission pattern
    const { toolName, ruleContent } = permissionRuleValueFromString(toolSpec)

    // Special case: Agent tool carries allowedAgentTypes metadata in its spec
    if (toolName === AGENT_TOOL_NAME) {
      if (ruleContent) {
        // Parse comma-separated agent types: "worker, researcher" → ["worker", "researcher"]
        allowedAgentTypes = ruleContent.split(',').map(s => s.trim())
      }
      // For sub-agents, Agent is excluded by filterToolsForAgent — mark the spec
      // valid for allowedAgentTypes tracking but skip tool resolution. If the
      // available tools do include Agent, it resolves as a normal tool.
      if (!isMainThread && !availableToolMap.has(AGENT_TOOL_NAME)) {
        validTools.push(toolSpec)
        continue
      }
      // For main thread, filtering was skipped so Agent is in availableToolMap —
      // fall through to normal resolution below.
    }

    const tool = availableToolMap.get(toolName)
    if (tool) {
      validTools.push(toolSpec)
      if (!resolvedToolsSet.has(tool)) {
        resolved.push(tool)
        resolvedToolsSet.add(tool)
      }
    } else if (replTool && REPL_ONLY_TOOLS.has(toolName)) {
      validTools.push(toolSpec)
      if (!resolvedToolsSet.has(replTool)) {
        resolved.push(replTool)
        resolvedToolsSet.add(replTool)
      }
    } else if (blanketDisallowedToolSet.has(toolName)) {
      // Removed by disallowedTools: listed in neither group
    } else if (allToolNames.has(toolName)) {
      unavailableTools.push(toolSpec)
    } else {
      invalidTools.push(toolSpec)
    }
  }

  // With search embedded in the shell, Glob and Grep are not in the pool; an
  // agent that lists them and gets no Bash still has them
  if (
    hasEmbeddedSearchTools() &&
    !resolved.some(tool => toolMatchesName(tool, BASH_TOOL_NAME))
  ) {
    const searchTools: Record<string, Tool> = {
      [GLOB_TOOL_NAME]: GlobTool,
      [GREP_TOOL_NAME]: GrepTool,
    }
    const stillInvalid: string[] = []
    for (const toolSpec of invalidTools) {
      const { toolName } = permissionRuleValueFromString(toolSpec)
      const searchTool = searchTools[toolName]
      if (!searchTool || disallowedToolSet.has(toolName)) {
        stillInvalid.push(toolSpec)
        continue
      }
      validTools.push(toolSpec)
      if (!resolvedToolsSet.has(searchTool)) {
        resolved.push(searchTool)
        resolvedToolsSet.add(searchTool)
      }
    }
    invalidTools.splice(0, invalidTools.length, ...stillInvalid)
  }

  return {
    hasWildcard: false,
    validTools,
    invalidTools,
    unavailableTools,
    resolvedTools: resolved,
    allowedAgentTypes,
  }
}

export const agentToolResultSchema = lazySchema(() =>
  z.object({
    agentId: z.string(),
    // Optional: older persisted sessions won't have this (resume replays
    // results verbatim without re-validation). Used to gate the sync
    // result trailer — one-shot built-ins skip the SendMessage hint.
    agentType: z.string().optional(),
    content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
    totalToolUseCount: z.number(),
    totalDurationMs: z.number(),
    totalTokens: z.number(),
    usage: z.object({
      input_tokens: z.number(),
      output_tokens: z.number(),
      cache_creation_input_tokens: z.number().nullable(),
      cache_read_input_tokens: z.number().nullable(),
      server_tool_use: z
        .object({
          web_search_requests: z.number(),
          web_fetch_requests: z.number(),
        })
        .nullable(),
      service_tier: z.enum(['standard', 'priority', 'batch']).nullable(),
      cache_creation: z
        .object({
          ephemeral_1h_input_tokens: z.number(),
          ephemeral_5m_input_tokens: z.number(),
        })
        .nullable(),
    }),
    toolStats: z
      .object({
        readCount: z.number(),
        searchCount: z.number(),
        bashCount: z.number(),
        editFileCount: z.number(),
        linesAdded: z.number(),
        linesRemoved: z.number(),
        otherToolCount: z.number(),
      })
      .optional(),
  }),
)

export type AgentToolResult = z.input<ReturnType<typeof agentToolResultSchema>>

export function countToolUses(messages: MessageType[]): number {
  let count = 0
  for (const m of messages) {
    if (m.type === 'assistant') {
      for (const block of m.message.content) {
        if (block.type === 'tool_use') {
          count++
        }
      }
    }
  }
  return count
}

// frameCount is not in agentToolResultSchema and has no producer; nested
// counts are only accumulated.
export type AgentToolStats = NonNullable<AgentToolResult['toolStats']> & {
  frameCount?: number
}

/**
 * Tool-use counts for a finished subagent (edit tools also count added and
 * removed lines), plus the toolStats of nested Agent results. Undefined when
 * the subagent used no tools.
 */
function collectAgentToolStats(
  messages: MessageType[],
): AgentToolStats | undefined {
  const stats: AgentToolStats = {
    readCount: 0,
    searchCount: 0,
    bashCount: 0,
    editFileCount: 0,
    linesAdded: 0,
    linesRemoved: 0,
    otherToolCount: 0,
  }
  for (const m of messages) {
    if (m.type === 'assistant') {
      for (const block of m.message.content) {
        if (block.type !== 'tool_use') continue
        switch (block.name) {
          case FILE_READ_TOOL_NAME:
            stats.readCount++
            break
          case GREP_TOOL_NAME:
          case GLOB_TOOL_NAME:
            stats.searchCount++
            break
          case BASH_TOOL_NAME:
            stats.bashCount++
            break
          case AGENT_TOOL_NAME:
          case LEGACY_AGENT_TOOL_NAME:
            break
          default:
            if (EDIT_TOOL_NAMES.has(block.name)) {
              const { added, removed } = countEditLines(block.name, block.input)
              stats.editFileCount++
              stats.linesAdded += added
              stats.linesRemoved += removed
            } else {
              stats.otherToolCount++
            }
        }
      }
    } else if (m.type === 'user') {
      const nested = (
        m.toolUseResult as { toolStats?: AgentToolStats } | undefined
      )?.toolStats
      if (nested) {
        stats.readCount += nested.readCount
        stats.searchCount += nested.searchCount
        stats.bashCount += nested.bashCount
        stats.editFileCount += nested.editFileCount
        stats.linesAdded += nested.linesAdded
        stats.linesRemoved += nested.linesRemoved
        stats.otherToolCount += nested.otherToolCount
        if (nested.frameCount) {
          stats.frameCount = (stats.frameCount ?? 0) + nested.frameCount
        }
      }
    }
  }
  const total =
    stats.readCount +
    stats.searchCount +
    stats.bashCount +
    stats.editFileCount +
    stats.otherToolCount +
    (stats.frameCount ?? 0)
  return total > 0 ? stats : undefined
}

export function finalizeAgentTool(
  agentMessages: MessageType[],
  agentId: string,
  metadata: {
    prompt: string
    resolvedAgentModel: string
    isBuiltInAgent: boolean
    startTime: number
    agentType: string
    isAsync: boolean
    source?: string
    /** The plugin of a plugin agent */
    pluginId?: ParsedPluginIdentifier
  },
): AgentToolResult {
  const {
    prompt,
    resolvedAgentModel,
    isBuiltInAgent,
    startTime,
    agentType,
    isAsync,
    source,
    pluginId,
  } = metadata

  const lastAssistantMessage = getLastAssistantMessage(agentMessages)
  if (lastAssistantMessage === undefined) {
    throw new Error('No assistant messages found')
  }
  // Extract text content from the agent's response. If the final assistant
  // message is a pure tool_use block (loop exited mid-turn), fall back to
  // the most recent assistant message that has text content.
  let content = lastAssistantMessage.message.content.filter(
    _ => _.type === 'text',
  )
  if (content.length === 0) {
    for (let i = agentMessages.length - 1; i >= 0; i--) {
      const m = agentMessages[i]!
      if (m.type !== 'assistant') continue
      const textBlocks = m.message.content.filter(_ => _.type === 'text')
      if (textBlocks.length > 0) {
        content = textBlocks
        break
      }
    }
  }

  const totalTokens = getTokenCountFromUsage(lastAssistantMessage.message.usage)
  const totalToolUseCount = countToolUses(agentMessages)
  const durationMs = Date.now() - startTime
  const assistantMessageIds = new Set<string>()
  for (const m of agentMessages) {
    if (m.type === 'assistant') assistantMessageIds.add(m.message.id)
  }

  logEvent('tengu_agent_tool_completed', {
    agent_type:
      agentType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    model:
      resolvedAgentModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    prompt_char_count: prompt.length,
    response_char_count: content.reduce((sum, b) => sum + b.text.length, 0),
    assistant_message_count: assistantMessageIds.size,
    total_tool_uses: totalToolUseCount,
    duration_ms: durationMs,
    total_tokens: totalTokens,
    is_built_in_agent: isBuiltInAgent,
    is_async: isAsync,
  })

  const logDetails = isToolDetailsLoggingEnabled()
  const isOfficialPlugin =
    pluginId && isOfficialMarketplaceName(pluginId.marketplace)
  const reportedAgentType =
    isBuiltInAgent || isOfficialPlugin || logDetails ? agentType : 'custom'
  void logOTelEvent('subagent_completed', {
    agent_type: reportedAgentType,
    ...(source && { 'agent.source': source }),
    is_built_in: isBuiltInAgent,
    is_async: isAsync,
    total_tokens: totalTokens,
    total_tool_uses: totalToolUseCount,
    duration_ms: durationMs,
    model: resolvedAgentModel,
    ...(pluginId && {
      plugin_id_hash: hashPluginId(pluginId.name, pluginId.marketplace),
      'plugin.name':
        isOfficialPlugin || logDetails ? pluginId.name : THIRD_PARTY_NAME,
    }),
  })

  // Signal to inference that this subagent's cache chain can be evicted.
  const lastRequestId = lastAssistantMessage.requestId
  if (lastRequestId) {
    logEvent('tengu_cache_eviction_hint', {
      scope:
        'subagent_end' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      last_request_id:
        lastRequestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  }

  return {
    agentId,
    agentType,
    content,
    totalDurationMs: Date.now() - startTime,
    totalTokens,
    totalToolUseCount,
    usage: lastAssistantMessage.message.usage,
    toolStats: collectAgentToolStats(agentMessages),
  }
}

/**
 * Returns the name of the last tool_use block in an assistant message,
 * or undefined if the message is not an assistant message with tool_use.
 */
export function getLastToolUseName(message: MessageType): string | undefined {
  if (message.type !== 'assistant') return undefined
  const block = message.message.content.findLast(b => b.type === 'tool_use')
  return block?.type === 'tool_use' ? block.name : undefined
}

export function emitTaskProgress(
  tracker: ProgressTracker,
  taskId: string,
  toolUseId: string | undefined,
  description: string,
  startTime: number,
  lastToolName: string,
  subagentType?: string,
): void {
  const progress = getProgressUpdate(tracker)
  emitTaskProgressEvent({
    taskId,
    toolUseId,
    description: progress.lastActivity?.activityDescription ?? description,
    subagentType,
    startTime,
    totalTokens: progress.tokenCount,
    toolUses: progress.toolUseCount,
    lastToolName,
  })
}

export async function classifyHandoffIfNeeded({
  agentMessages,
  tools,
  toolPermissionContext,
  abortSignal,
  subagentType,
  totalToolUseCount,
}: {
  agentMessages: MessageType[]
  tools: Tools
  toolPermissionContext: AppState['toolPermissionContext']
  abortSignal: AbortSignal
  subagentType: string
  totalToolUseCount: number
}): Promise<string | null> {
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    if (toolPermissionContext.mode !== 'auto') return null

    const agentTranscript = buildTranscriptForClassifier(agentMessages, tools)
    if (!agentTranscript) return null

    const classifierResult = await classifyYoloAction(
      agentMessages,
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: "Sub-agent has finished and is handing back control to the main agent. Review the sub-agent's work based on the block rules and let the main agent know if any file is dangerous (the main agent will see the reason).",
          },
        ],
      },
      tools,
      toolPermissionContext as ToolPermissionContext,
      abortSignal,
    )

    const handoffDecision = classifierResult.unavailable
      ? 'unavailable'
      : classifierResult.shouldBlock
        ? 'blocked'
        : 'allowed'
    logEvent('tengu_auto_mode_decision', {
      decision:
        handoffDecision as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName:
        // Use legacy name for analytics continuity across the Task→Agent rename
        LEGACY_AGENT_TOOL_NAME as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      inProtectedNamespace: isInProtectedNamespace(),
      classifierModel:
        classifierResult.model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      agentType:
        subagentType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolUseCount: totalToolUseCount,
      isHandoff: true,
      // For handoff, the relevant agent completion is the subagent's final
      // assistant message — the last thing the classifier transcript shows
      // before the handoff review prompt.
      agentMsgId: getLastAssistantMessage(agentMessages)?.message
        .id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      classifierStage:
        classifierResult.stage as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      classifierFailureMode:
        classifierResult.failureMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      classifierStage1RequestId:
        classifierResult.stage1RequestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      classifierStage1MsgId:
        classifierResult.stage1MsgId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      classifierStage2RequestId:
        classifierResult.stage2RequestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      classifierStage2MsgId:
        classifierResult.stage2MsgId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })

    if (classifierResult.shouldBlock) {
      // When classifier is unavailable, still propagate the sub-agent's
      // results but with a warning so the parent agent can verify the work.
      if (classifierResult.unavailable) {
        logForDebugging(
          'Handoff classifier unavailable, allowing sub-agent output with warning',
          { level: 'warn' },
        )
        return `Note: The safety classifier was unavailable when reviewing this sub-agent's work. Please carefully verify the sub-agent's actions and output before acting on them.`
      }

      logForDebugging(
        `Handoff classifier flagged sub-agent output: ${classifierResult.reason}`,
        { level: 'warn' },
      )
      return `SECURITY WARNING: This sub-agent performed actions that may violate security policy. Reason: ${classifierResult.reason}. Review the sub-agent's actions carefully before acting on its output.`
    }
  }

  return null
}

/**
 * Extract a partial result string from an agent's accumulated messages.
 * Used when an async agent is killed to preserve what it accomplished.
 * Returns undefined if no text content is found.
 */
export function extractPartialResult(
  messages: MessageType[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.type !== 'assistant') continue
    const text = extractTextContent(m.message.content, '\n')
    if (text) {
      return text
    }
  }
  return undefined
}

/**
 * Drives a background agent from spawn to terminal notification.
 * Shared between AgentTool's async-from-start path and resumeAgentBackground.
 */
export async function runAsyncAgentLifecycle({
  taskId,
  abortController,
  makeStream,
  metadata,
  description,
  toolUseContext,
  taskRegistry,
  agentIdForCleanup,
  enableSummarization,
  getWorktreeResult,
}: {
  taskId: string
  abortController: AbortController
  makeStream: (
    onCacheSafeParams:
      | ((p: CacheSafeParams, getMessages: () => MessageType[]) => void)
      | undefined,
    onQueryProgress: () => void,
  ) => AsyncGenerator<MessageType, void>
  metadata: Parameters<typeof finalizeAgentTool>[2]
  description: string
  toolUseContext: ToolUseContext
  taskRegistry: TaskRegistry
  agentIdForCleanup: string
  enableSummarization: boolean
  getWorktreeResult: () => Promise<{
    worktreePath?: string
    worktreeBranch?: string
  }>
}): Promise<void> {
  let stopSummarization: (() => void) | undefined
  const agentMessages: MessageType[] = []
  const stallTimeoutMs =
    parseInt(process.env.CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS || '', 10) ||
    600_000
  let stallTimer: ReturnType<typeof setTimeout> | null = null
  let lastMessageType = 'none'
  // Set by whichever of the stall watchdog and the stream finishes the task
  let settled = false
  // What the [Stall] agent_completion line reports
  const startedAt = Date.now()
  let turnCount = 0
  let lastAssistantId: string | undefined
  let lastToolUseId: string | undefined
  let lastToolResultId: string | undefined
  // Tool uses still waiting for their result
  const toolUsesInFlight = new Set<string>()
  let lastAssistantMessage: MessageType | undefined
  let lastProgressAt = Date.now()
  const logCompletion = (
    exitPath: 'completed' | 'cancelled' | 'error' | 'watchdog_stall',
    details?: { errorKind?: string },
  ) => {
    const now = Date.now()
    const finalStopReason =
      lastAssistantMessage?.type === 'assistant'
        ? (lastAssistantMessage.message.stop_reason ?? 'null')
        : 'none'
    const fields = [
      `agentId=${taskId}`,
      `agentType=${metadata.agentType ?? 'unknown'}`,
      `exitPath=${exitPath}`,
      `durationMs=${now - startedAt}`,
      `turns=${turnCount}`,
      `finalStopReason=${finalStopReason}`,
      `lastChunkAgeMs=${now - lastProgressAt}`,
      `lastToolUseId=${lastToolUseId ?? 'none'}`,
      `lastToolResultSeen=${lastToolResultId ?? 'none'}`,
    ]
    if (details?.errorKind) fields.push(`errorKind=${details.errorKind}`)
    logForDebugging(`[Stall] agent_completion ${fields.join(' ')}`, {
      level:
        exitPath === 'watchdog_stall' || exitPath === 'error' ? 'warn' : 'info',
    })
  }
  const clearStallTimer = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer)
      stallTimer = null
    }
  }
  // Fail the agent if the stream yields nothing and reports no query progress
  // for stallTimeoutMs while no tool is running
  const resetStallTimer = () => {
    clearStallTimer()
    stallTimer = setTimeout(() => {
      stallTimer = null
      if (settled) return
      if (toolUsesInFlight.size > 0) {
        logForDebugging(
          `[AsyncAgent ${taskId}] stall watchdog deferred — ${toolUsesInFlight.size} tool(s) in flight (toolUseIds=${[...toolUsesInFlight].join(',')})`,
        )
        resetStallTimer()
        return
      }
      settled = true
      logForDebugging(
        `[AsyncAgent ${taskId}] stall watchdog fired after ${stallTimeoutMs}ms with no progress (last message: ${lastMessageType}); aborting`,
        { level: 'error' },
      )
      logEvent('tengu_async_agent_stall_timeout', {
        agent_type:
          metadata.agentType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        stall_ms: stallTimeoutMs,
        last_message_type:
          lastMessageType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        message_count: agentMessages.length,
      })
      abortController.abort()
      stopSummarization?.()
      logCompletion('watchdog_stall')
      const msg = `Agent stalled: no progress for ${stallTimeoutMs / 1000}s (stream watchdog did not recover)`
      logFeatureBad('subagent_complete', 'subagent_stall_timeout')
      failAsyncAgent(taskId, msg, taskRegistry)
      enqueueAgentNotification({
        taskId,
        description,
        status: 'failed',
        error: msg,
        taskRegistry,
        abortSpeculation: toolUseContext.abortSpeculation,
        toolUseId: toolUseContext.toolUseId,
        finalMessage: extractPartialResult(agentMessages),
      })
    }, stallTimeoutMs)
    stallTimer.unref?.()
  }
  // Query progress re-arms the watchdog, at most once per heartbeat interval
  let lastHeartbeatAt = 0
  const heartbeatIntervalMs = Math.min(stallTimeoutMs * 0.1, 1000)
  const onQueryProgress = () => {
    const now = Date.now()
    lastProgressAt = now
    if (now - lastHeartbeatAt < heartbeatIntervalMs) return
    lastHeartbeatAt = now
    lastMessageType = 'query_progress'
    resetStallTimer()
  }
  try {
    const tracker = createProgressTracker()
    const resolveActivity = createActivityDescriptionResolver(
      toolUseContext.options.tools,
    )
    const onCacheSafeParams = enableSummarization
      ? (params: CacheSafeParams, getMessages: () => MessageType[]) => {
          const { stop } = startAgentSummarization(
            taskId,
            asAgentId(taskId),
            params,
            getMessages,
            taskRegistry,
          )
          stopSummarization = stop
        }
      : undefined
    resetStallTimer()
    for await (const message of makeStream(
      onCacheSafeParams,
      onQueryProgress,
    )) {
      lastMessageType =
        message.type === 'system' && 'subtype' in message
          ? `system:${message.subtype}`
          : message.type
      if (message.type === 'assistant') {
        if (message.message.id !== lastAssistantId) {
          turnCount += 1
          lastAssistantId = message.message.id
        }
        lastAssistantMessage = message
        for (const block of message.message.content) {
          if (block.type === 'tool_use') {
            lastToolUseId = block.id
            toolUsesInFlight.add(block.id)
          }
        }
      } else if (message.type === 'user') {
        const content = message.message.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (typeof block === 'object' && block?.type === 'tool_result') {
              lastToolResultId = block.tool_use_id
              toolUsesInFlight.delete(block.tool_use_id)
            }
          }
        }
      }
      resetStallTimer()
      // API error notices count as activity but are not kept as messages
      if (message.type === 'system' && message.subtype === 'api_error') continue
      agentMessages.push(message)
      // Append immediately when UI holds the task (retain). Bootstrap reads
      // disk in parallel and UUID-merges the prefix — disk-write-before-yield
      // means live is always a suffix of disk, so merge is order-correct.
      taskRegistry.update<LocalAgentTaskState>(taskId, t => {
        if (!t.retain) return t
        const base = t.messages ?? []
        return { ...t, messages: [...base, message] }
      })
      updateProgressFromMessage(
        tracker,
        message,
        resolveActivity,
        toolUseContext.options.tools,
      )
      updateAsyncAgentProgress(
        taskId,
        getProgressUpdate(tracker),
        taskRegistry,
      )
      const lastToolName = getLastToolUseName(message)
      if (lastToolName) {
        emitTaskProgress(
          tracker,
          taskId,
          toolUseContext.toolUseId,
          description,
          metadata.startTime,
          lastToolName,
          metadata.agentType,
        )
      }
    }

    clearStallTimer()
    if (settled) return
    settled = true
    stopSummarization?.()
    logCompletion('completed')

    const agentResult = finalizeAgentTool(agentMessages, taskId, metadata)

    // Mark task completed FIRST so TaskOutput(block=true) unblocks
    // immediately. classifyHandoffIfNeeded (API call) and getWorktreeResult
    // (git exec) are notification embellishments that can hang — they must
    // not gate the status transition (gh-20236).
    completeAsyncAgent(agentResult, taskRegistry)
    logFeatureOk('subagent_complete')

    let finalMessage = extractTextContent(agentResult.content, '\n')

    if (feature('TRANSCRIPT_CLASSIFIER')) {
      const handoffWarning = await classifyHandoffIfNeeded({
        agentMessages,
        tools: toolUseContext.options.tools,
        toolPermissionContext: getPermissionContext(toolUseContext),
        abortSignal: abortController.signal,
        subagentType: metadata.agentType,
        totalToolUseCount: agentResult.totalToolUseCount,
      })
      if (handoffWarning) {
        finalMessage = `${handoffWarning}\n\n${finalMessage}`
      }
    }

    const worktreeResult = await getWorktreeResult()

    enqueueAgentNotification({
      taskId,
      description,
      status: 'completed',
      taskRegistry,
      abortSpeculation: toolUseContext.abortSpeculation,
      finalMessage,
      usage: {
        totalTokens: getTokenCountFromTracker(tracker),
        toolUses: agentResult.totalToolUseCount,
        durationMs: agentResult.totalDurationMs,
      },
      toolUseId: toolUseContext.toolUseId,
      ...worktreeResult,
    })
  } catch (error) {
    clearStallTimer()
    if (settled) return
    settled = true
    stopSummarization?.()
    if (error instanceof AbortError) {
      // killAsyncAgent is a no-op if TaskStop already set status='killed' —
      // but only this catch handler has agentMessages, so the notification
      // must fire unconditionally. Transition status BEFORE worktree cleanup
      // so TaskOutput unblocks even if git hangs (gh-20236).
      logCompletion('cancelled')
      killAsyncAgent(taskId, taskRegistry)
      logEvent('tengu_agent_tool_terminated', {
        agent_type:
          metadata.agentType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        model:
          metadata.resolvedAgentModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        duration_ms: Date.now() - metadata.startTime,
        is_async: true,
        is_built_in_agent: metadata.isBuiltInAgent,
        reason:
          'user_kill_async' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      const worktreeResult = await getWorktreeResult()
      const partialResult = extractPartialResult(agentMessages)
      enqueueAgentNotification({
        taskId,
        description,
        status: 'killed',
        taskRegistry,
      abortSpeculation: toolUseContext.abortSpeculation,
        toolUseId: toolUseContext.toolUseId,
        finalMessage: partialResult,
        ...worktreeResult,
      })
      return
    }
    const msg = errorMessage(error)
    logCompletion('error', {
      errorKind:
        error instanceof Error ? `${error.name}:${msg.slice(0, 80)}` : 'unknown',
    })
    logFeatureBad('subagent_complete', 'subagent_async_errored')
    failAsyncAgent(taskId, msg, taskRegistry)
    const worktreeResult = await getWorktreeResult()
    enqueueAgentNotification({
      taskId,
      description,
      status: 'failed',
      error: msg,
      taskRegistry,
      abortSpeculation: toolUseContext.abortSpeculation,
      toolUseId: toolUseContext.toolUseId,
      finalMessage: extractPartialResult(agentMessages),
      ...worktreeResult,
    })
  } finally {
    clearStallTimer()
    clearInvokedSkillsForAgent(agentIdForCleanup)
    clearDumpState(agentIdForCleanup)
  }
}
