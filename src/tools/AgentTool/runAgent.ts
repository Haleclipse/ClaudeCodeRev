import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import { randomUUID } from 'crypto'
import uniqBy from 'lodash-es/uniqBy.js'
import { logForDebugging } from 'src/utils/debug.js'
import { getProjectRoot, getSessionId } from '../../bootstrap/state.js'
import { getCommand, getSkillToolCommands, hasCommand } from '../../commands.js'
import {
  DEFAULT_AGENT_PROMPT,
  enhanceSystemPromptWithEnvDetails,
} from '../../constants/prompts.js'
import type { QuerySource } from '../../constants/querySource.js'
import { getSystemContext, getUserContext } from '../../context.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import { query } from '../../query.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { getDumpPromptsPath } from '../../services/api/dumpPrompts.js'
import {
  cleanupAgentTracking,
  isPromptCacheBreakDetectionEnabled,
} from '../../services/api/promptCacheBreakDetection.js'
import {
  connectToServer,
  fetchToolsForClient,
} from '../../services/mcp/client.js'
import { getMcpConfigByName } from '../../services/mcp/config.js'
import type { CompactEvent } from '../../services/api/loopEvents.js'
import type {
  MCPServerConnection,
  ScopedMcpServerConfig,
} from '../../services/mcp/types.js'
import type {
  HintClearsEvent,
  HostEvent,
  Tool,
  ToolEvent,
  ToolPermissionContext,
  Tools,
  ToolUseContext,
} from '../../Tool.js'
import { hasAgentKeepalive } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { killShellTasksForAgent } from '../../tasks/LocalShellTask/killShellTasks.js'
import type { Command } from '../../types/command.js'
import type { AgentId } from '../../types/ids.js'
import type {
  AssistantMessage,
  Message,
  ProgressMessage,
  RequestStartEvent,
  StreamEvent,
  SystemCompactBoundaryMessage,
  TombstoneMessage,
  ToolUseSummaryMessage,
  UserMessage,
} from '../../types/message.js'
import {
  clearSentSkillNames,
  createAttachmentMessage,
  getDeferredToolsDeltaAttachment,
  getSkillListingAttachments,
} from '../../utils/attachments.js'
import {
  getPermissionContext,
  type PermissionLayer,
} from '../../utils/contextLayers.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { AbortError } from '../../utils/errors.js'
import { getDisplayPath } from '../../utils/file.js'
import {
  cloneFileStateCache,
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from '../../utils/fileStateCache.js'
import {
  type CacheSafeParams,
  createSubagentContext,
} from '../../utils/forkedAgent.js'
import { registerFrontmatterHooks } from '../../utils/hooks/registerFrontmatterHooks.js'
import {
  executeStopHooks,
  executeSubagentStartHooks,
} from '../../utils/hooks.js'
import { createUserMessage } from '../../utils/messages.js'
import { getAgentModel } from '../../utils/model/agent.js'
import type { ModelAlias } from '../../utils/model/aliases.js'
import {
  clearAgentTranscriptSubdir,
  setAgentTranscriptSubdir,
} from '../../utils/sessionPaths.js'
import {
  recordForkContextRef,
  recordSidechainTranscript,
  writeAgentMetadata,
} from '../../utils/sessionStorage.js'
import {
  isRestrictedToPluginOnly,
  isSourceAdminTrusted,
} from '../../utils/settings/pluginOnlyPolicy.js'
import { textBefore } from '../../utils/stringUtils.js'
import {
  asSystemPrompt,
  type SystemPrompt,
} from '../../utils/systemPromptType.js'
import {
  isPerfettoTracingEnabled,
  registerAgent as registerPerfettoAgent,
  unregisterAgent as unregisterPerfettoAgent,
} from '../../utils/telemetry/perfettoTracing.js'
import type { ContentReplacementState } from '../../utils/toolResultStorage.js'
import { createAgentId } from '../../utils/uuid.js'
import {
  resolveAgentTools,
  shouldStripTaskToolsForSubagent,
  SUBAGENT_TASK_TOOL_NAMES,
} from './agentToolUtils.js'
import { type AgentDefinition, isBuiltInAgent } from './loadAgentsDir.js'

/**
 * Initialize agent-specific MCP servers
 * Agents can define their own MCP servers in their frontmatter that are additive
 * to the parent's MCP clients. These servers are connected when the agent starts
 * and cleaned up when the agent finishes.
 *
 * @param agentDefinition The agent definition with optional mcpServers
 * @param parentClients MCP clients inherited from parent context
 * @returns Merged clients (parent + agent-specific), the agent-specific clients
 * on their own, agent MCP tools, and cleanup function
 */
async function initializeAgentMcpServers(
  agentDefinition: AgentDefinition,
  parentClients: MCPServerConnection[],
): Promise<{
  clients: MCPServerConnection[]
  agentClients: MCPServerConnection[]
  tools: Tools
  cleanup: () => Promise<void>
}> {
  // If no agent-specific servers defined, return parent clients as-is
  if (!agentDefinition.mcpServers?.length) {
    return {
      clients: parentClients,
      agentClients: [],
      tools: [],
      cleanup: async () => {},
    }
  }

  // When MCP is locked to plugin-only, skip frontmatter MCP servers for
  // USER-CONTROLLED agents only. Plugin, built-in, and policySettings agents
  // are admin-trusted — their frontmatter MCP is part of the admin-approved
  // surface. Blocking them (as the first cut did) breaks plugin agents that
  // legitimately need MCP, contradicting "plugin-provided always loads."
  const agentIsAdminTrusted = isSourceAdminTrusted(agentDefinition.source)
  if (isRestrictedToPluginOnly('mcp') && !agentIsAdminTrusted) {
    logForDebugging(
      `[Agent: ${agentDefinition.agentType}] Skipping MCP servers: strictPluginOnlyCustomization locks MCP to plugin-only (agent source: ${agentDefinition.source})`,
    )
    return {
      clients: parentClients,
      agentClients: [],
      tools: [],
      cleanup: async () => {},
    }
  }

  // Connect to all servers in parallel, then collect the results in the order
  // the servers were declared
  const results = await Promise.all(
    agentDefinition.mcpServers.map(async spec => {
      let config: ScopedMcpServerConfig | null = null
      let name: string
      let isNewlyCreated = false

      if (typeof spec === 'string') {
        // Reference by name - look up in existing MCP configs
        // This uses the memoized connectToServer, so we may get a shared client
        name = spec
        config = getMcpConfigByName(spec)
        if (!config) {
          logForDebugging(
            `[Agent: ${agentDefinition.agentType}] MCP server not found: ${spec}`,
            { level: 'warn' },
          )
          return null
        }
      } else {
        // Inline definition as { [name]: config }
        // These are agent-specific servers that should be cleaned up
        const entries = Object.entries(spec)
        if (entries.length !== 1) {
          logForDebugging(
            `[Agent: ${agentDefinition.agentType}] Invalid MCP server spec: expected exactly one key`,
            { level: 'warn' },
          )
          return null
        }
        const [serverName, serverConfig] = entries[0]!
        name = serverName
        config = {
          ...serverConfig,
          scope: 'dynamic' as const,
        } as ScopedMcpServerConfig
        isNewlyCreated = true
      }

      // Connect to the server
      const client = await connectToServer(name, config)

      // Fetch tools if connected
      let tools: Tool[] = []
      if (client.type === 'connected') {
        tools = await fetchToolsForClient(client)
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Connected to MCP server '${name}' with ${tools.length} tools`,
        )
      } else {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Failed to connect to MCP server '${name}': ${client.type}`,
          { level: 'warn' },
        )
      }
      return { client, tools, isNewlyCreated }
    }),
  )

  const agentClients: MCPServerConnection[] = []
  // Track which clients were newly created (inline definitions) vs. shared from parent
  // Only newly created clients should be cleaned up when the agent finishes
  const newlyCreatedClients: MCPServerConnection[] = []
  const agentTools: Tool[] = []
  for (const result of results) {
    if (!result) continue
    agentClients.push(result.client)
    if (result.isNewlyCreated) {
      newlyCreatedClients.push(result.client)
    }
    agentTools.push(...result.tools)
  }

  // Create cleanup function for agent-specific servers
  // Only clean up newly created clients (inline definitions), not shared/referenced ones
  // Shared clients (referenced by string name) are memoized and used by the parent context
  const cleanup = async () => {
    for (const client of newlyCreatedClients) {
      if (client.type === 'connected') {
        try {
          await client.cleanup()
        } catch (error) {
          logForDebugging(
            `[Agent: ${agentDefinition.agentType}] Error cleaning up MCP server '${client.name}': ${error}`,
            { level: 'warn' },
          )
        }
      }
    }
  }

  // Return merged clients (parent + agent-specific) and agent tools
  return {
    clients: [...parentClients, ...agentClients],
    agentClients,
    tools: agentTools,
    cleanup,
  }
}

/** Metrics of a subagent's API request, for the consumers of runAgent */
type ApiMetricsUpdate = Extract<HostEvent, { type: 'api_metrics' }>

type QueryMessage =
  | StreamEvent
  | RequestStartEvent
  | Message
  | ToolUseSummaryMessage
  | TombstoneMessage
  | CompactEvent
  | ToolEvent
  | HintClearsEvent

/**
 * Type guard to check if a message from query() is a recordable Message type.
 * Matches the types we want to record: assistant, user, progress, or system compact_boundary.
 */
function isRecordableMessage(
  msg: QueryMessage,
): msg is
  | AssistantMessage
  | UserMessage
  | ProgressMessage
  | SystemCompactBoundaryMessage {
  return (
    msg.type === 'assistant' ||
    msg.type === 'user' ||
    msg.type === 'progress' ||
    (msg.type === 'system' &&
      'subtype' in msg &&
      msg.subtype === 'compact_boundary')
  )
}

export async function* runAgent({
  agentDefinition,
  promptMessages,
  toolUseContext,
  canUseTool,
  isAsync,
  canShowPermissionPrompts,
  forkContextMessages,
  querySource,
  spawnedBySkill,
  override,
  model,
  maxTurns,
  preserveToolUseResults,
  availableTools,
  allowedTools,
  onCacheSafeParams,
  contentReplacementState,
  useExactTools,
  worktreePath,
  cwd,
  description,
  name,
  toolUseId,
  transcriptSubdir,
  onQueryProgress,
  isTeammate = false,
  resumePersistedCount,
}: {
  agentDefinition: AgentDefinition
  promptMessages: Message[]
  toolUseContext: ToolUseContext
  canUseTool: CanUseToolFn
  isAsync: boolean
  /** Whether this agent can show permission prompts. Defaults to !isAsync.
   * Set to true for in-process teammates that run async but share the terminal. */
  canShowPermissionPrompts?: boolean
  forkContextMessages?: Message[]
  querySource: QuerySource
  /** Skill that was active when this agent was spawned, for attribution */
  spawnedBySkill?: string
  override?: {
    userContext?: { [k: string]: string }
    systemContext?: { [k: string]: string }
    systemPrompt?: SystemPrompt
    abortController?: AbortController
    agentId?: AgentId
    replHydration?: ToolUseContext['replHydration']
  }
  model?: ModelAlias
  maxTurns?: number
  /** Preserve toolUseResult on messages for subagents with viewable transcripts */
  preserveToolUseResults?: boolean
  /** Precomputed tool pool for the worker agent. Computed by the caller
   * (AgentTool.tsx) to avoid a circular dependency between runAgent and tools.ts.
   * Always contains the full tool pool assembled with the worker's own permission
   * mode, independent of the parent's tool restrictions. */
  availableTools: Tools
  /** Tool permission rules to add to the agent's session allow rules.
   * When provided, replaces ALL allow rules so the agent only has what's
   * explicitly listed (parent approvals don't leak through). */
  allowedTools?: string[]
  /** Optional callback invoked with CacheSafeParams after constructing the agent's
   * system prompt, context, and tools. Used by background summarization to fork
   * the agent's conversation for periodic progress summaries; getMessages reads
   * the conversation as it grows. */
  onCacheSafeParams?: (
    params: CacheSafeParams,
    getMessages: () => Message[],
  ) => void
  /** Replacement state reconstructed from a resumed sidechain transcript so
   * the same tool results are re-replaced (prompt cache stability). When
   * omitted, createSubagentContext clones the parent's state. */
  contentReplacementState?: ContentReplacementState
  /** When true, use availableTools directly without filtering through
   * resolveAgentTools(). Also inherits the parent's thinkingConfig and
   * isNonInteractiveSession instead of overriding them. Used by the fork
   * subagent path to produce byte-identical API request prefixes for
   * prompt cache hits. */
  useExactTools?: boolean
  /** Worktree path if the agent was spawned with isolation: "worktree".
   * Persisted to metadata so resume can restore the correct cwd. */
  worktreePath?: string
  /** Working directory the agent was started with. Persisted to metadata so
   * resume can restore it. */
  cwd?: string
  /** Original task description from AgentTool input. Persisted to metadata
   * so a resumed agent's notification can show the original description. */
  description?: string
  /** Name the agent was started with. Persisted to metadata so resume can
   * register it again. */
  name?: string
  /** Optional subdirectory under subagents/ to group this agent's transcript
   * with related ones (e.g. workflows/<runId> for workflow subagents). */
  transcriptSubdir?: string
  /** Optional callback fired on every message yielded by query() — including
   * stream_event deltas that runAgent otherwise drops. Use to detect liveness
   * during long single-block streams (e.g. thinking) where no assistant
   * message is yielded for >60s. */
  onQueryProgress?: () => void
  /** In-process teammates keep the todo/task tools that tengu_shale_finch
   * strips from other subagents. */
  isTeammate?: boolean
  /** On resume, the number of leading messages already in the transcript; only
   * the ones after them are recorded. */
  resumePersistedCount?: number
  /** The tool use that spawns the agent, persisted to its metadata */
  toolUseId?: string
}): AsyncGenerator<Message | ApiMetricsUpdate, void> {
  // Track subagent usage for feature discovery

  const parentPermissionContext = getPermissionContext(toolUseContext)
  const permissionMode = parentPermissionContext.mode

  const resolvedAgentModel = getAgentModel(
    agentDefinition.model,
    toolUseContext.options.mainLoopModel,
    model,
    permissionMode,
  )

  const agentId = override?.agentId ? override.agentId : createAgentId()

  // Route this agent's transcript into a grouping subdirectory if requested
  // (e.g. workflow subagents write to subagents/workflows/<runId>/).
  if (transcriptSubdir) {
    setAgentTranscriptSubdir(agentId, transcriptSubdir)
  }

  // Register agent in Perfetto trace for hierarchy visualization
  if (isPerfettoTracingEnabled()) {
    const parentId = toolUseContext.agentId ?? getSessionId()
    registerPerfettoAgent(agentId, agentDefinition.agentType, parentId)
  }

  // Log API calls path for subagents (ant-only)
  if (process.env.USER_TYPE === 'ant') {
    logForDebugging(
      `[Subagent ${agentDefinition.agentType}] API calls: ${getDisplayPath(getDumpPromptsPath(agentId))}`,
    )
  }

  // Handle message forking for context sharing
  // Filter out incomplete tool calls from parent messages to avoid API errors
  const contextMessages: Message[] = forkContextMessages
    ? filterIncompleteToolCalls(forkContextMessages)
    : []
  const initialMessages: Message[] = [...contextMessages, ...promptMessages]
  const forkPointUuid =
    forkContextMessages !== undefined ? contextMessages.at(-1)?.uuid : undefined

  const agentReadFileState =
    forkContextMessages !== undefined
      ? cloneFileStateCache(toolUseContext.readFileState)
      : createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE)

  const [baseUserContext, baseSystemContext] = await Promise.all([
    override?.userContext ?? getUserContext(),
    override?.systemContext ??
      getSystemContext(toolUseContext.options.cacheBreakerPhrase),
  ])

  // Read-only agents (Explore, Plan) don't act on commit/PR/lint rules from
  // CLAUDE.md — the main agent has full context and interprets their output.
  // Dropping claudeMd here saves ~5-15 Gtok/week across 34M+ Explore spawns.
  // Explicit override.userContext from callers is preserved untouched.
  // Kill-switch defaults true; flip tengu_slim_subagent_claudemd=false to revert.
  const shouldOmitClaudeMd =
    agentDefinition.omitClaudeMd &&
    !override?.userContext &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_slim_subagent_claudemd', true)
  const { claudeMd: _omittedClaudeMd, ...userContextNoClaudeMd } =
    baseUserContext
  const resolvedUserContext = shouldOmitClaudeMd
    ? userContextNoClaudeMd
    : baseUserContext

  // Explore/Plan are read-only search agents — the parent-session-start
  // gitStatus (up to 40KB, explicitly labeled stale) is dead weight. If they
  // need git info they run `git status` themselves and get fresh data.
  // Saves ~1-3 Gtok/week fleet-wide.
  const { gitStatus: _omittedGitStatus, ...systemContextNoGit } =
    baseSystemContext
  const resolvedSystemContext =
    agentDefinition.agentType === 'Explore' ||
    agentDefinition.agentType === 'Plan'
      ? systemContextNoGit
      : baseSystemContext

  // Override permission mode if agent defines one
  // However, don't override if parent is in bypassPermissions or acceptEdits mode - those should always take precedence
  // For async agents, also set shouldAvoidPermissionPrompts since they can't show UI
  const agentPermissionMode = agentDefinition.permissionMode
  // Memoized on the input object: when the parent's toolPermissionContext is
  // unchanged, return the same derived context object.
  let lastPermissionContextInput: ToolPermissionContext | undefined
  let lastPermissionContextOutput: ToolPermissionContext | undefined
  function deriveAgentPermissionContext(
    parentContext: ToolPermissionContext,
  ): ToolPermissionContext {
    if (
      parentContext === lastPermissionContextInput &&
      lastPermissionContextOutput
    ) {
      return lastPermissionContextOutput
    }
    lastPermissionContextInput = parentContext
    let toolPermissionContext = parentContext

    // Override permission mode if agent defines one (unless parent is bypassPermissions, acceptEdits, or auto)
    if (
      agentPermissionMode &&
      parentContext.mode !== 'bypassPermissions' &&
      parentContext.mode !== 'acceptEdits' &&
      !(feature('TRANSCRIPT_CLASSIFIER') && parentContext.mode === 'auto')
    ) {
      toolPermissionContext = {
        ...toolPermissionContext,
        mode: agentPermissionMode,
      }
    }

    // Set flag to auto-deny prompts for agents that can't show UI
    // Use explicit canShowPermissionPrompts if provided, otherwise:
    //   - bubble mode: always show prompts (bubbles to parent terminal)
    //   - default: !isAsync (sync agents show prompts, async agents don't)
    const shouldAvoidPrompts =
      canShowPermissionPrompts !== undefined
        ? !canShowPermissionPrompts
        : agentPermissionMode === 'bubble'
          ? false
          : isAsync
    if (shouldAvoidPrompts) {
      toolPermissionContext = {
        ...toolPermissionContext,
        shouldAvoidPermissionPrompts: true,
      }
    }

    // For background agents that can show prompts, await automated checks
    // (classifier, permission hooks) before showing the permission dialog.
    // Since these are background agents, waiting is fine — the user should
    // only be interrupted when automated checks can't resolve the permission.
    // This applies to bubble mode (always) and explicit canShowPermissionPrompts.
    if (isAsync && !shouldAvoidPrompts) {
      toolPermissionContext = {
        ...toolPermissionContext,
        awaitAutomatedChecksBeforeDialog: true,
      }
    }

    // Scope tool permissions: when allowedTools is provided, use them as session rules.
    // IMPORTANT: Preserve cliArg rules (from SDK's --allowedTools) since those are
    // explicit permissions from the SDK consumer that should apply to all agents.
    // Only clear session-level rules from the parent to prevent unintended leakage.
    if (allowedTools !== undefined) {
      toolPermissionContext = {
        ...toolPermissionContext,
        alwaysAllowRules: {
          // Preserve SDK-level permissions from --allowedTools
          cliArg: parentContext.alwaysAllowRules.cliArg,
          // Use the provided allowedTools as session-level permissions
          session: [...allowedTools],
        },
      }
    }

    // Agents running in an isolated worktree get read/write access to it.
    if (
      worktreePath &&
      !toolPermissionContext.additionalWorkingDirectories.has(worktreePath)
    ) {
      toolPermissionContext = {
        ...toolPermissionContext,
        additionalWorkingDirectories: new Map([
          ...toolPermissionContext.additionalWorkingDirectories,
          [worktreePath, { path: worktreePath, source: 'session' as const }],
        ]),
      }
    }

    lastPermissionContextOutput = toolPermissionContext
    return toolPermissionContext
  }
  const agentGetAppState = () => {
    const state = toolUseContext.getAppState()
    const toolPermissionContext = deriveAgentPermissionContext(
      state.toolPermissionContext,
    )
    if (toolPermissionContext === state.toolPermissionContext) {
      return state
    }
    return {
      ...state,
      toolPermissionContext,
    }
  }
  // Override effort level if agent defines one
  const effortLayers: PermissionLayer[] =
    agentDefinition.effort !== undefined
      ? [{ kind: 'effort', effort: agentDefinition.effort }]
      : []

  const resolvedTools = useExactTools
    ? availableTools
    : resolveAgentTools(agentDefinition, availableTools, isAsync).resolvedTools
  const agentTools =
    !useExactTools && shouldStripTaskToolsForSubagent(isTeammate)
      ? resolvedTools.filter(tool => !SUBAGENT_TASK_TOOL_NAMES.has(tool.name))
      : resolvedTools

  const additionalWorkingDirectories = Array.from(
    parentPermissionContext.additionalWorkingDirectories.keys(),
  )

  const baseSystemPrompt = override?.systemPrompt
    ? override.systemPrompt
    : asSystemPrompt(
        await getAgentSystemPrompt(
          agentDefinition,
          toolUseContext,
          resolvedAgentModel,
          additionalWorkingDirectories,
          agentTools,
        ),
      )
  const systemPrompt =
    !useExactTools &&
    isEnvTruthy(process.env.CLAUDE_CODE_ENABLE_APPEND_SUBAGENT_PROMPT) &&
    toolUseContext.options.appendSubagentSystemPrompt
      ? asSystemPrompt([
          ...baseSystemPrompt,
          toolUseContext.options.appendSubagentSystemPrompt,
        ])
      : baseSystemPrompt

  // Determine abortController:
  // - Override takes precedence
  // - Async agents get a new unlinked controller (runs independently)
  // - Sync agents share parent's controller
  const agentAbortController = override?.abortController
    ? override.abortController
    : isAsync
      ? new AbortController()
      : toolUseContext.abortController

  // Execute SubagentStart hooks and collect additional context
  const additionalContexts: string[] = []
  for await (const hookResult of executeSubagentStartHooks(
    agentId,
    agentDefinition.agentType,
    agentAbortController.signal,
    undefined,
    toolUseContext.getAppState,
  )) {
    if (
      hookResult.additionalContexts &&
      hookResult.additionalContexts.length > 0
    ) {
      additionalContexts.push(...hookResult.additionalContexts)
    }
  }

  // Add SubagentStart hook context as a user message (consistent with SessionStart/UserPromptSubmit)
  if (additionalContexts.length > 0) {
    const contextMessage = createAttachmentMessage({
      type: 'hook_additional_context',
      content: additionalContexts,
      hookName: 'SubagentStart',
      toolUseID: randomUUID(),
      hookEvent: 'SubagentStart',
    })
    initialMessages.push(contextMessage)
  }

  // Register agent's frontmatter hooks (scoped to agent lifecycle)
  // Pass isAgent=true to convert Stop hooks to SubagentStop (since subagents trigger SubagentStop)
  // Same admin-trusted gate for frontmatter hooks: under ["hooks"] alone
  // (skills/agents not locked), user agents still load — block their
  // frontmatter-hook REGISTRATION here where source is known, rather than
  // blanket-blocking all session hooks at execution time (which would
  // also kill plugin agents' hooks).
  const hooksAllowedForThisAgent =
    !isRestrictedToPluginOnly('hooks') ||
    isSourceAdminTrusted(agentDefinition.source)
  if (agentDefinition.hooks && hooksAllowedForThisAgent) {
    registerFrontmatterHooks(
      toolUseContext.sessionHooksRegistry,
      agentId,
      agentDefinition.hooks,
      `agent '${agentDefinition.agentType}'`,
      true, // isAgent - converts Stop to SubagentStop
    )
  }

  // Preload skills from agent frontmatter
  const skillsToPreload = agentDefinition.skills ?? []
  if (skillsToPreload.length > 0) {
    const allSkills = await getSkillToolCommands(getProjectRoot())

    // Filter valid skills and warn about missing ones
    const validSkills: Array<{
      skillName: string
      skill: (typeof allSkills)[0] & { type: 'prompt' }
    }> = []

    for (const skillName of skillsToPreload) {
      // Resolve the skill name, trying multiple strategies:
      // 1. Exact match (hasCommand checks name, userFacingName, aliases)
      // 2. Fully-qualified with agent's plugin prefix (e.g., "my-skill" → "plugin:my-skill")
      // 3. Suffix match on ":skillName" for plugin-namespaced skills
      const resolvedName = resolveSkillName(
        skillName,
        allSkills,
        agentDefinition,
      )
      if (!resolvedName) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Warning: Skill '${skillName}' specified in frontmatter was not found`,
          { level: 'warn' },
        )
        continue
      }

      const skill = getCommand(resolvedName, allSkills)
      if (skill.type !== 'prompt') {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Warning: Skill '${skillName}' is not a prompt-based skill`,
          { level: 'warn' },
        )
        continue
      }
      validSkills.push({ skillName, skill })
    }

    // Load all skill contents concurrently and add to initial messages
    const { formatSkillLoadingMetadata } = await import(
      '../../utils/processUserInput/processSlashCommand.js'
    )
    const loaded = await Promise.all(
      validSkills.map(async ({ skillName, skill }) => ({
        skillName,
        skill,
        content: await skill.getPromptForCommand('', toolUseContext),
      })),
    )
    for (const { skillName, skill, content } of loaded) {
      logForDebugging(
        `[Agent: ${agentDefinition.agentType}] Preloaded skill '${skillName}'`,
      )

      // Add command-message metadata so the UI shows which skill is loading
      const metadata = formatSkillLoadingMetadata(
        skillName,
        skill.progressMessage,
      )

      initialMessages.push(
        createUserMessage({
          content: [{ type: 'text', text: metadata }, ...content],
          isMeta: true,
        }),
      )
    }
  }

  // Initialize agent-specific MCP servers (additive to parent's servers)
  const {
    clients: mergedMcpClients,
    agentClients,
    tools: agentMcpTools,
    cleanup: mcpCleanup,
  } = await initializeAgentMcpServers(
    agentDefinition,
    toolUseContext.options.mcpClients,
  )

  // Merge agent MCP tools with resolved agent tools, deduplicating by name.
  // resolvedTools is already deduplicated (see resolveAgentTools), so skip
  // the spread + uniqBy overhead when there are no agent-specific MCP tools.
  const allTools =
    agentMcpTools.length > 0
      ? uniqBy([...agentTools, ...agentMcpTools], 'name')
      : agentTools

  // Announce the deferred tools up front, so the subagent knows about them
  // from its first turn. Fork children inherit the parent's tool set.
  if (!useExactTools) {
    for (const attachment of getDeferredToolsDeltaAttachment(
      allTools,
      resolvedAgentModel,
      initialMessages,
      { callSite: 'attachments_subagent', querySource },
    )) {
      initialMessages.push(createAttachmentMessage(attachment))
    }
  }

  // Build agent-specific options
  const agentOptions: ToolUseContext['options'] = {
    isNonInteractiveSession: useExactTools
      ? toolUseContext.options.isNonInteractiveSession
      : isAsync
        ? true
        : (toolUseContext.options.isNonInteractiveSession ?? false),
    appendSystemPrompt: toolUseContext.options.appendSystemPrompt,
    appendSubagentSystemPrompt: toolUseContext.options.appendSubagentSystemPrompt,
    spawnedBySkill,
    tools: allTools,
    commands: [],
    debug: toolUseContext.options.debug,
    verbose: toolUseContext.options.verbose,
    mainLoopModel: resolvedAgentModel,
    // For fork children (useExactTools), inherit thinking config to match the
    // parent's API request prefix for prompt cache hits. For regular
    // sub-agents, disable thinking to control output token costs.
    thinkingConfig: useExactTools
      ? toolUseContext.options.thinkingConfig
      : { type: 'disabled' as const },
    mcpClients: mergedMcpClients,
    // Mid-turn refreshes of the parent's clients keep the agent's own servers
    refreshMcpClients: toolUseContext.options.refreshMcpClients
      ? () => {
          const refreshed = toolUseContext.options.refreshMcpClients!()
          return agentClients.length > 0
            ? [...refreshed, ...agentClients]
            : refreshed
        }
      : undefined,
    mcpResources: toolUseContext.options.mcpResources,
    agentDefinitions: toolUseContext.options.agentDefinitions,
    messageClientPlatform: toolUseContext.options.messageClientPlatform,
    toolAliases: toolUseContext.options.toolAliases,
    autoCompactWindow: toolUseContext.options.autoCompactWindow,
    fastMode: toolUseContext.options.fastMode,
    cacheBreakerPhrase: toolUseContext.options.cacheBreakerPhrase,
    activeGoal: toolUseContext.options.activeGoal,
    ultraplanSessionUrl: toolUseContext.options.ultraplanSessionUrl,
    // Fork children (useExactTools path) need querySource on context.options
    // for the recursive-fork guard at AgentTool.tsx call() — it checks
    // options.querySource === 'agent:builtin:fork'. This survives autocompact
    // (which rewrites messages, not context.options). Without this, the guard
    // reads undefined and only the message-scan fallback fires — which
    // autocompact defeats by replacing the fork-boilerplate message.
    ...(useExactTools && { querySource }),
  }

  // Create subagent context using shared helper
  // - Sync agents share setAppState and the abortController with parent
  // - Async agents are fully isolated (but with explicit unlinked abortController)
  const agentToolUseContext = createSubagentContext(toolUseContext, {
    options: agentOptions,
    agentId,
    agentType: agentDefinition.agentType,
    messages: initialMessages,
    readFileState: agentReadFileState,
    abortController: agentAbortController,
    getAppState: agentGetAppState,
    permissionLayers: effortLayers,
    // Sync agents share these callbacks with parent
    shareSetAppState: !isAsync,
    criticalSystemReminder_EXPERIMENTAL:
      agentDefinition.criticalSystemReminder_EXPERIMENTAL,
    contentReplacementState,
  })

  if (override?.replHydration) {
    agentToolUseContext.replHydration = override.replHydration
  }

  // List the available skills in the first request. The listing is computed even
  // when the initial messages already carry one, which records the names as
  // sent for this agent.
  {
    const hasSkillListing = initialMessages.some(
      message =>
        message.type === 'attachment' &&
        message.attachment.type === 'skill_listing',
    )
    const skillListing = await getSkillListingAttachments(
      agentToolUseContext,
    ).catch(error => {
      logForDebugging(
        `[Agent: ${agentDefinition.agentType}] Failed to compute skill listing attachment: ${error}`,
        { level: 'error' },
      )
      return []
    })
    if (!hasSkillListing) {
      for (const attachment of skillListing) {
        initialMessages.push(createAttachmentMessage(attachment))
      }
    }
  }

  // Preserve tool use results for subagents with viewable transcripts (in-process teammates)
  if (preserveToolUseResults) {
    agentToolUseContext.preserveToolUseResults = true
  }

  // Expose cache-safe params for background summarization (prompt cache sharing)
  // and a live copy of the conversation, appended to as the query yields
  let liveMessages: Message[] | null = null
  if (onCacheSafeParams) {
    const messages = [...initialMessages]
    liveMessages = messages
    onCacheSafeParams(
      {
        systemPrompt,
        userContext: resolvedUserContext,
        systemContext: resolvedSystemContext,
        toolUseContext: agentToolUseContext,
        forkContextMessages: initialMessages,
      },
      () => messages,
    )
  }

  // Record initial messages before the query loop starts, plus the agentType
  // so resume can route correctly when subagent_type is omitted. Both writes
  // are fire-and-forget — persistence failure shouldn't block the agent.
  // A resumed agent only records what follows the history already on disk. A
  // fork of the main thread's messages records a reference to them instead of
  // a copy.
  let messagesToRecord = initialMessages
  let recordAfterUuid: UUID | null = null
  if (resumePersistedCount !== undefined) {
    messagesToRecord = initialMessages.slice(resumePersistedCount)
    recordAfterUuid = (initialMessages[resumePersistedCount - 1]?.uuid ??
      null) as UUID | null
  } else if (
    forkContextMessages !== undefined &&
    forkContextMessages === toolUseContext.messages &&
    toolUseContext.agentId === undefined
  ) {
    const parentLastUuid = contextMessages.at(-1)?.uuid as UUID | undefined
    if (parentLastUuid !== undefined) {
      messagesToRecord = initialMessages.slice(contextMessages.length)
      void recordForkContextRef({
        agentId,
        parentSessionId: getSessionId() as UUID,
        parentLastUuid,
        contextLength: contextMessages.length,
      }).catch(_err =>
        logForDebugging(`Failed to record fork-context-ref: ${_err}`),
      )
    }
  }
  void recordSidechainTranscript(
    messagesToRecord,
    agentId,
    recordAfterUuid,
  ).catch(_err =>
    logForDebugging(`Failed to record sidechain transcript: ${_err}`),
  )
  void writeAgentMetadata(agentId, {
    agentType: agentDefinition.agentType,
    ...(worktreePath && { worktreePath }),
    ...(cwd && { cwd }),
    ...(description && { description }),
    ...(name && { name }),
    ...(toolUseId && { toolUseId }),
  }).catch(_err => logForDebugging(`Failed to write agent metadata: ${_err}`))

  // Track the last recorded message UUID for parent chain continuity
  let lastRecordedUuid: UUID | null =
    (messagesToRecord.at(-1)?.uuid as UUID | undefined) ?? recordAfterUuid
  // Whether SubagentStop hooks already ran inside the query (or the query
  // finished normally); if not, finally runs them once.
  let subagentStopHandled = false
  // Id of the parent's API metrics entry for the in-flight subagent request
  let apiMetricsEntryId: string | undefined

  try {
    for await (const message of query({
      messages: initialMessages,
      systemPrompt,
      userContext: resolvedUserContext,
      systemContext: resolvedSystemContext,
      canUseTool,
      toolUseContext: agentToolUseContext,
      querySource,
      spawnedBySkill,
      maxTurns: maxTurns ?? agentDefinition.maxTurns,
      forkPointUuid,
    })) {
      onQueryProgress?.()
      if (
        (message.type === 'attachment' &&
          'hookEvent' in message.attachment &&
          message.attachment.hookEvent === 'SubagentStop') ||
        (message.type === 'progress' &&
          message.data?.type === 'hook_progress' &&
          message.data.hookEvent === 'SubagentStop')
      ) {
        subagentStopHandled = true
      }
      // Report subagent API request starts to the parent's metrics display
      // so TTFT/OTPS update during subagent execution.
      if (
        message.type === 'stream_event' &&
        message.event.type === 'message_start' &&
        message.ttftMs != null
      ) {
        apiMetricsEntryId = randomUUID()
        yield {
          type: 'api_metrics',
          event: {
            type: 'start',
            ttftMs: message.ttftMs,
            id: apiMetricsEntryId,
          },
        }
        continue
      }
      // Close the entry with the request's output token count.
      if (
        message.type === 'stream_event' &&
        message.event.type === 'message_delta' &&
        message.event.usage.output_tokens != null &&
        apiMetricsEntryId != null
      ) {
        yield {
          type: 'api_metrics',
          event: {
            type: 'end',
            outputTokens: message.event.usage.output_tokens,
            id: apiMetricsEntryId,
          },
        }
        apiMetricsEntryId = undefined
      }

      // Hand API errors to the caller without recording them
      if (message.type === 'system' && message.subtype === 'api_error') {
        yield message
        continue
      }

      // Yield attachment messages (e.g., structured_output) without recording them
      if (message.type === 'attachment') {
        liveMessages?.push(message)
        // Handle max turns reached signal from query.ts
        if (message.attachment.type === 'max_turns_reached') {
          logForDebugging(
            `[Agent: ${agentDefinition.agentType}] Reached max turns limit (${message.attachment.maxTurns})`,
          )
          break
        }
        yield message
        continue
      }

      if (isRecordableMessage(message)) {
        if (message.type !== 'progress') liveMessages?.push(message)
        // Record only the new message with correct parent (O(1) per message)
        await recordSidechainTranscript(
          [message],
          agentId,
          lastRecordedUuid,
        ).catch(err =>
          logForDebugging(`Failed to record sidechain transcript: ${err}`),
        )
        if (message.type !== 'progress') {
          lastRecordedUuid = message.uuid
        }
        yield message
      }
    }

    subagentStopHandled = true
    if (agentAbortController.signal.aborted) {
      throw new AbortError()
    }

    // Run callback if provided (only built-in agents have callbacks)
    if (isBuiltInAgent(agentDefinition) && agentDefinition.callback) {
      agentDefinition.callback()
    }
  } finally {
    // A background agent that completed with keepalive reasons leaves its
    // monitors and background shell tasks running
    const keepBackgroundTasks =
      isAsync &&
      subagentStopHandled &&
      !agentAbortController.signal.aborted &&
      hasAgentKeepalive(agentId, toolUseContext.taskRegistry)
    const cleanupSteps: Array<{
      name: string
      /** Skipped while the agent's background tasks are kept */
      keepaliveGated?: boolean
      run: () => unknown
    }> = [
      {
        // The query threw or the generator was closed early before
        // SubagentStop ran: run it once here.
        name: 'SubagentStop',
        run: async () => {
          if (subagentStopHandled) return
          try {
            for await (const _ of executeStopHooks(
              undefined,
              undefined,
              5000,
              false,
              agentId,
              agentToolUseContext,
              undefined,
              agentDefinition.agentType,
            )) {
              // drain
            }
          } catch (error) {
            logForDebugging(
              `[runAgent] SubagentStop on interrupted query failed: ${error}`,
            )
          }
        },
      },
      // Clean up agent-specific MCP servers (runs on normal completion, abort,
      // or error)
      { name: 'mcp', run: () => mcpCleanup() },
      // Clean up agent's session hooks
      {
        name: 'sessionHooks',
        run: () => {
          if (agentDefinition.hooks) {
            toolUseContext.sessionHooksRegistry.clear(agentId)
          }
        },
      },
      // Clean up prompt cache tracking state for this agent
      {
        name: 'promptCacheTracking',
        run: () => {
          if (
            feature('PROMPT_CACHE_BREAK_DETECTION') &&
            isPromptCacheBreakDetectionEnabled()
          ) {
            cleanupAgentTracking(agentId)
          }
        },
      },
      // Release cloned file state cache memory
      {
        name: 'readFileState',
        run: () => agentToolUseContext.readFileState.clear(),
      },
      // Forget which skill names this agent was sent
      {
        name: 'sentSkillNames',
        run: () => clearSentSkillNames(agentId),
      },
      // Release the cloned fork context messages
      {
        name: 'initialMessages',
        run: () => {
          initialMessages.length = 0
        },
      },
      {
        name: 'liveMessages',
        run: () => {
          if (liveMessages) liveMessages.length = 0
        },
      },
      {
        name: 'replHydrationSnapshot',
        run: () => {
          agentToolUseContext.replHydration = undefined
        },
      },
      // Release perfetto agent registry entry
      { name: 'perfetto', run: () => unregisterPerfettoAgent(agentId) },
      // Release transcript subdir mapping
      {
        name: 'transcriptSubdir',
        run: () => clearAgentTranscriptSubdir(agentId),
      },
      // Release this agent's todos entry. Without this, every subagent that
      // called TodoWrite leaves a key in AppState.todos forever (even after all
      // items complete, the value is [] but the key stays). Whale sessions
      // spawn hundreds of agents; each orphaned key is a small leak that adds up.
      {
        name: 'todos',
        run: () => toolUseContext.agentLifecycle.clearTodos(agentId),
      },
      // Same for the agent's REPL VM context — and stop its pending timers so
      // setTimeout/setInterval callbacks don't fire after the agent is gone.
      {
        name: 'replContext',
        run: () => {
          const replContext = toolUseContext.getReplContexts()[agentId]
          if (replContext) {
            replContext.clearAllTimers()
            toolUseContext.setReplContext(agentId, undefined)
          }
        },
      },
      {
        name: 'mcpMonitors',
        keepaliveGated: true,
        run: () => {
          /* eslint-disable @typescript-eslint/no-require-imports */
          if (feature('MONITOR_MCP')) {
            const mcpMod =
              require('../../tasks/MonitorMcpTask/MonitorMcpTask.js') as typeof import('../../tasks/MonitorMcpTask/MonitorMcpTask.js')
            mcpMod.killMonitorMcpTasksForAgent(
              agentId,
              toolUseContext.taskRegistry,
            )
          }
          /* eslint-enable @typescript-eslint/no-require-imports */
        },
      },
      // Kill any background bash tasks this agent spawned. Without this, a
      // `run_in_background` shell loop (e.g. test fixture fake-logs.sh) outlives
      // the agent as a PPID=1 zombie once the main session eventually exits.
      // Skipped (keepaliveGated) when a background agent completes with
      // keepalive reasons: its background shells are then left to finish, and a
      // command a subagent starts in the background is killed after
      // CLAUDE_SUBAGENT_BG_SHELL_MAX_MS.
      {
        name: 'shellTasks',
        keepaliveGated: true,
        run: () =>
          killShellTasksForAgent(agentId, toolUseContext.taskRegistry),
      },
    ]
    for (const step of cleanupSteps) {
      if (keepBackgroundTasks && step.keepaliveGated) continue
      await step.run()
    }
  }
}

/**
 * Filters out assistant messages with incomplete tool calls (tool uses without results).
 * This prevents API errors when sending messages with orphaned tool calls.
 */
export function filterIncompleteToolCalls(messages: Message[]): Message[] {
  // Build a set of tool use IDs that have results
  const toolUseIdsWithResults = new Set<string>()

  for (const message of messages) {
    if (message?.type === 'user') {
      const userMessage = message as UserMessage
      const content = userMessage.message.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_result' && block.tool_use_id) {
            toolUseIdsWithResults.add(block.tool_use_id)
          }
        }
      }
    }
  }

  // Filter out assistant messages that contain tool calls without results
  return messages.filter(message => {
    if (message?.type === 'assistant') {
      const assistantMessage = message as AssistantMessage
      const content = assistantMessage.message.content
      if (Array.isArray(content)) {
        // Check if this assistant message has any tool uses without results
        const hasIncompleteToolCall = content.some(
          block =>
            block.type === 'tool_use' &&
            block.id &&
            !toolUseIdsWithResults.has(block.id),
        )
        // Exclude messages with incomplete tool calls
        return !hasIncompleteToolCall
      }
    }
    // Keep all non-assistant messages and assistant messages without tool calls
    return true
  })
}

async function getAgentSystemPrompt(
  agentDefinition: AgentDefinition,
  toolUseContext: Pick<ToolUseContext, 'options'>,
  resolvedAgentModel: string,
  additionalWorkingDirectories: string[],
  resolvedTools: readonly Tool[],
): Promise<string[]> {
  const enabledToolNames = new Set(resolvedTools.map(t => t.name))
  try {
    const agentPrompt = agentDefinition.getSystemPrompt({ toolUseContext })
    const prompts = [agentPrompt]

    return await enhanceSystemPromptWithEnvDetails(
      prompts,
      resolvedAgentModel,
      additionalWorkingDirectories,
      enabledToolNames,
    )
  } catch (_error) {
    return enhanceSystemPromptWithEnvDetails(
      [DEFAULT_AGENT_PROMPT],
      resolvedAgentModel,
      additionalWorkingDirectories,
      enabledToolNames,
    )
  }
}

/**
 * Resolve a skill name from agent frontmatter to a registered command name.
 *
 * Plugin skills are registered with namespaced names (e.g., "my-plugin:my-skill")
 * but agents reference them with bare names (e.g., "my-skill"). This function
 * tries multiple resolution strategies:
 *
 * 1. Exact match via hasCommand (name, userFacingName, aliases)
 * 2. Prefix with agent's plugin name (e.g., "my-skill" → "my-plugin:my-skill")
 * 3. Suffix match — find any command whose name ends with ":skillName"
 */
function resolveSkillName(
  skillName: string,
  allSkills: Command[],
  agentDefinition: AgentDefinition,
): string | null {
  // 1. Direct match
  if (hasCommand(skillName, allSkills)) {
    return skillName
  }

  // 2. Try prefixing with the agent's plugin name
  // Plugin agents have agentType like "pluginName:agentName"
  const pluginPrefix = textBefore(agentDefinition.agentType, ':')
  if (pluginPrefix) {
    const qualifiedName = `${pluginPrefix}:${skillName}`
    if (hasCommand(qualifiedName, allSkills)) {
      return qualifiedName
    }
  }

  // 3. Suffix match — find a skill whose name ends with ":skillName"
  const suffix = `:${skillName}`
  const match = allSkills.find(cmd => cmd.name.endsWith(suffix))
  if (match) {
    return match.name
  }

  return null
}
