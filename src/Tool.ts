import type {
  ToolResultBlockParam,
  ToolUseBlockParam,
} from '@anthropic-ai/sdk/resources/index.mjs'
import type { ToolExecution } from '@modelcontextprotocol/sdk/types.js'
import type { UUID } from 'crypto'
import type { z } from 'zod/v4'
import type { Command } from './commands.js'
import type { RequestDialog } from './dialogs/dialogContract.js'
import type { CanUseToolFn } from './hooks/useCanUseTool.js'
import type { ThinkingConfig } from './utils/thinking.js'

export type ToolInputJSONSchema = {
  [x: string]: unknown
  type: 'object'
  properties?: {
    [x: string]: unknown
  }
}

import type { Notification } from './context/notifications.js'
import type {
  MCPServerConnection,
  ServerResource,
} from './services/mcp/types.js'
import type {
  AgentDefinition,
  AgentDefinitionsResult,
} from './tools/AgentTool/loadAgentsDir.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  ProgressMessage,
  SystemLocalCommandMessage,
  SystemMessage,
  UserMessage,
} from './types/message.js'
// Import permission types from centralized location to break import cycles
// Import PermissionResult from centralized location to break import cycles
import type {
  AdditionalWorkingDirectory,
  PermissionMode,
  PermissionResult,
} from './types/permissions.js'
// Import tool progress types from centralized location to break import cycles
import type {
  AgentToolProgress,
  BashProgress,
  MCPProgress,
  REPLToolProgress,
  ShellProgress,
  SkillToolProgress,
  TaskOutputProgress,
  ToolProgressData,
  WebSearchProgress,
} from './types/tools.js'
import type { CommandLifecycleListener } from './utils/commandLifecycle.js'
import type { FileStateCache } from './utils/fileStateCache.js'
import type { MemorySelector } from './memdir/memorySelector.js'
import type { DenialTrackingState } from './utils/permissions/denialTracking.js'
import type { SystemPrompt } from './utils/systemPromptType.js'
import type { ContentReplacementState } from './utils/toolResultStorage.js'
import type { IsolationLatch } from './services/tools/toolIsolationLatch.js'
import type { ApiConnectionStatus } from './services/api/connectionStatus.js'
import type { PermissionLayer } from './utils/contextLayers.js'

// Re-export progress types for backwards compatibility
export type {
  AgentToolProgress,
  BashProgress,
  MCPProgress,
  REPLToolProgress,
  SkillToolProgress,
  TaskOutputProgress,
  WebSearchProgress,
}

import type { CompactEvent } from './services/api/loopEvents.js'
import type { MessageQueue } from './utils/messageQueueManager.js'
import type { QuerySource } from './constants/querySource.js'
import type { ReplContext, AppState } from './state/AppStateStore.js'
import type { ReplHydration } from './tools/REPLTool/types.js'
import type { WebBrowserSlice } from './state/webBrowserState.js'
import type { HookProgress } from './types/hooks.js'
import type { AgentId } from './types/ids.js'
import type { DeepImmutable } from './types/utils.js'
import type { AgentLifecycle } from './utils/agentLifecycle.js'
import type { ClassifierApprovalsState } from './utils/classifierApprovals.js'
import type { AttributionOp } from './utils/commitAttribution.js'
import type { FileHistoryOp, FileHistoryState } from './utils/fileHistory.js'
import type { SessionHooksRegistry } from './utils/hooks/sessionHooks.js'
import type { SessionState } from './utils/sessionState.js'
import type { TeammateColors } from './utils/swarm/teammateColors.js'
import type { FlagSettingsPatch } from './utils/applyFlagSettings.js'
import type { ApiMetricsEvent } from './utils/messages.js'
import type { TaskRegistry } from './utils/task/framework.js'
import type { Theme, ThemeName } from './utils/theme.js'

export type QueryChainTracking = {
  chainId: string
  depth: number
}

export type ValidationResult =
  | { result: true }
  | {
      result: false
      message: string
      errorCode: number
    }

export type SetToolJSXFn = (
  args: {
    jsx: React.ReactNode | null
    shouldHidePromptInput: boolean
    shouldContinueAnimation?: true
    showSpinner?: boolean
    isLocalJSXCommand?: boolean
    isImmediate?: boolean
    /** Set to true to clear a local JSX command (e.g., from its onDone callback) */
    clearLocalJSX?: boolean
  } | null,
) => void

// Import tool permission types from centralized location to break import cycles
import type { ToolPermissionRulesBySource } from './types/permissions.js'

// Re-export for backwards compatibility
export type { ToolPermissionRulesBySource }

// Apply DeepImmutable to the imported type
export type ToolPermissionContext = DeepImmutable<{
  mode: PermissionMode
  additionalWorkingDirectories: Map<string, AdditionalWorkingDirectory>
  /** Mapped network drives trusted as working directories: drive path to the drive and UNC paths */
  trustedNetworkDirectories?: Map<string, string[]>
  alwaysAllowRules: ToolPermissionRulesBySource
  alwaysDenyRules: ToolPermissionRulesBySource
  alwaysAskRules: ToolPermissionRulesBySource
  isBypassPermissionsModeAvailable: boolean
  isAutoModeAvailable?: boolean
  /** Tool-name aliases from the SDK `initialize` request */
  toolAliases?: Record<string, string>
  strippedDangerousRules?: ToolPermissionRulesBySource
  /** When true, permission prompts are auto-denied (e.g., background agents that can't show UI) */
  shouldAvoidPermissionPrompts?: boolean
  /** When true, automated checks (classifier, hooks) are awaited before showing the permission dialog (coordinator workers) */
  awaitAutomatedChecksBeforeDialog?: boolean
  /** Stores the permission mode before model-initiated plan mode entry, so it can be restored on exit */
  prePlanMode?: PermissionMode
  /** CLAUDE_CODE_REMOTE or remote mode; relaxes Claude-config path checks for auto-edit */
  isRemoteMode?: boolean
}>

export const getEmptyToolPermissionContext: () => ToolPermissionContext =
  () => ({
    mode: 'default',
    additionalWorkingDirectories: new Map(),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable: false,
  })

export type CompactProgressEvent =
  | {
      type: 'hooks_start'
      hookType: 'pre_compact' | 'post_compact' | 'session_start'
    }
  | { type: 'compact_start'; hintText?: string | null }
  | { type: 'compact_end' }

export type InProgressToolUseIDsAction =
  | { action: 'add' | 'remove'; ids: Iterable<string> }
  | { action: 'clear' }

export type ToolProgressEvent =
  | { kind: 'background_hint'; toolUseId: string }
  | {
      kind: 'bash_mode_progress'
      toolUseId: string
      input: string
      progress: ShellProgress | null
      verbose: boolean
    }
  | { kind: 'it2_setup_prompt'; toolUseId: string }
  | { kind: 'computer_use_approval'; toolUseId: string }
  | {
      kind: 'agent_progress'
      toolUseId: string
      progressMessages: ProgressMessage<ToolProgressData>[]
    }
  | { kind: 'clear'; toolUseId: string }

export type ToolUseContext = {
  options: {
    commands: Command[]
    debug: boolean
    mainLoopModel: string
    tools: Tools
    verbose: boolean
    thinkingConfig: ThinkingConfig
    mcpClients: MCPServerConnection[]
    mcpResources: Record<string, ServerResource[]>
    isNonInteractiveSession: boolean
    agentDefinitions: AgentDefinitionsResult
    maxBudgetUsd?: number
    /** Custom system prompt that replaces the default system prompt */
    customSystemPrompt?: string | string[]
    /** Additional system prompt appended after the main system prompt */
    appendSystemPrompt?: string
    /** Custom workflow body for the plan-mode system reminder */
    planModeInstructions?: string
    /** Additional system prompt appended to every Task-tool subagent (and propagated to nested subagents) */
    appendSubagentSystemPrompt?: string
    /** Override querySource for analytics tracking */
    querySource?: QuerySource
    /** `client_platform` of the user message being answered, for analytics */
    messageClientPlatform?: string
    /** API connection status of the turn being queried */
    connection?: ApiConnectionStatus
    /** Optional callback to get the latest tools (e.g., after MCP servers connect mid-query) */
    refreshTools?: () => Tools
    /** Optional callback to get the latest MCP clients mid-query */
    refreshMcpClients?: () => MCPServerConnection[]
    /** Set from the SDK `initialize` request: synchronous subagents also report their text and thinking blocks as progress */
    forwardSubagentText?: boolean
    /** Tool-name aliases from the SDK `initialize` request, applied before name resolution */
    toolAliases?: Record<string, string>
    /** Skill invoked in this turn (Skill tool or slash command) */
    activeSkill?: string
    /** Skill that was active when this subagent was spawned */
    spawnedBySkill?: string
    /** The app state's autoCompactWindow when the context was built */
    autoCompactWindow?: AppState['autoCompactWindow']
    /** The app state's fastMode when the context was built */
    fastMode?: AppState['fastMode']
    /** The app state's cacheBreakerPhrase when the context was built */
    cacheBreakerPhrase?: AppState['cacheBreakerPhrase']
  }
  abortController: AbortController
  /** The command queue this context reads queued commands from */
  messageQueue: MessageQueue
  readFileState: FileStateCache
  getAppState(): AppState
  /**
   * In a subagent that doesn't share the app state, only the frameUrls and
   * frameBannerHidden keys of an update reach the parent's state.
   */
  setAppState(f: (prev: AppState) => AppState): void
  /**
   * Layers that getPermissionContext and getEffortValue of
   * utils/contextLayers apply, in order, on top of the app state's
   * toolPermissionContext and effortValue.
   */
  permissionLayers?: PermissionLayer[]
  getToolPermissionContext: () => ToolPermissionContext
  getEffortValue: () => AppState['effortValue']
  getAutoCompactWindow: () => AppState['autoCompactWindow']
  getFastMode: () => AppState['fastMode']
  getCacheBreakerPhrase: () => AppState['cacheBreakerPhrase']
  getMcp: () => AppState['mcp']
  getWebBrowser: () => AppState['webBrowser']
  getComputerUseMcpState: () => AppState['computerUseMcpState']
  /** Change session settings. No-op for subagents that don't share the app state. */
  applyFlagSettings: (flags: FlagSettingsPatch) => void
  /** Update only toolPermissionContext; accepts a value or an updater. No-op for async subagents. */
  setToolPermissionContext: (
    update:
      | ToolPermissionContext
      | ((prev: ToolPermissionContext) => ToolPermissionContext),
  ) => void
  taskRegistry: TaskRegistry
  sessionHooksRegistry: SessionHooksRegistry
  setClassifierApprovals: (
    f: (prev: ClassifierApprovalsState) => ClassifierApprovalsState,
  ) => void
  getReplContexts: () => AppState['replContexts']
  setReplContext: (agentId: string, ctx: ReplContext | undefined) => void
  setWebBrowserSlice: (f: (prev: WebBrowserSlice) => WebBrowserSlice) => void
  abortSpeculation?: () => void
  // Records a non-allow permission decision for the SDK result's permission_denials
  onPermissionDenial?: (
    tool: Tool,
    toolUseID: string,
    input: Record<string, unknown>,
  ) => void
  sessionState?: SessionState
  agentLifecycle: AgentLifecycle
  teammateColors: TeammateColors
  setComputerUseMcpState?: (
    f: (prev: AppState['computerUseMcpState']) => AppState['computerUseMcpState'],
  ) => void
  /** Shows a dialog and resolves with its answer. Only the REPL and print/SDK
   * mode provide it; subagent contexts reuse the parent context's. */
  requestDialog?: RequestDialog
  /**
   * Notified when a queued command's uuid is started / completed. In
   * print/SDK mode this is the StructuredIO instance's onCommandLifecycle,
   * passed down via ask() and the QueryEngine config.
   */
  onCommandLifecycle?: CommandLifecycleListener
  setToolJSX?: SetToolJSXFn
  /** Report serializable tool progress keyed by toolUseId; the host decides how to render it. */
  emitToolProgress?: (event: ToolProgressEvent) => void
  addNotification?: (notif: Notification) => void
  /** Append a UI-only system message to the REPL message list. Stripped at the
   *  normalizeMessagesForAPI boundary — the Exclude<> makes that type-enforced. */
  appendSystemMessage?: (
    msg: Exclude<SystemMessage, SystemLocalCommandMessage>,
  ) => void
  /** Send an OS-level notification (iTerm2, Kitty, Ghostty, bell, etc.) */
  sendOSNotification?: (opts: {
    message: string
    notificationType: string
  }) => void
  nestedMemoryAttachmentTriggers?: Set<string>
  /**
   * CLAUDE.md paths already injected as nested_memory attachments this
   * session. Dedup for memoryFilesToAttachments — readFileState is an LRU
   * that evicts entries in busy sessions, so its .has() check alone can
   * re-inject the same CLAUDE.md dozens of times.
   */
  loadedNestedMemoryPaths?: Set<string>
  /** Session-scoped environment variables applied to shell commands. */
  sessionEnvVars?: Map<string, string>
  dynamicSkillDirTriggers?: Set<string>
  /** Skill names surfaced via skill_discovery this session. Telemetry only (feeds was_discovered). */
  discoveredSkillNames?: Set<string>
  /** Remote skills discovered this session (shared with subagent contexts). */
  discoveredRemoteSkills?: Map<string, unknown>
  /**
   * Relevant-memory selector conversation for this session. Contexts without
   * one skip the relevant-memory prefetch.
   */
  memorySelector?: MemorySelector
  userModified?: boolean
  /** Only wired in interactive (REPL) contexts; SDK/QueryEngine don't set this. */
  setHasInterruptibleToolInProgress?: (v: boolean) => void
  addResponseLength: (length: number) => void
  resetResponseLength: () => void
  /** Ant-only: push API metrics entries for OTPS tracking.
   *  Called by subagent streaming: a 'start' entry when a new API request
   *  starts and an 'end' entry with its output token count; `id` pairs them. */
  pushApiMetricsEntry?: (entry: ApiMetricsEvent & { id: string }) => void
  /** Compaction progress, SDK status, stream mode and response length events */
  onCompactEvent?: (event: CompactEvent) => void
  /** A fork's key for borrowing the parent's precomputed compaction */
  precomputeSourceKey?: string
  openMessageSelector?: () => void
  getFileHistoryState: () => FileHistoryState | undefined
  applyFileHistoryOp: (op: FileHistoryOp) => void
  applyAttributionOp: (op: AttributionOp) => void
  /** Consumer of the events that /clear yields */
  onQueryEvent?: (event: ConversationResetEvent) => void
  agentId?: AgentId // Only set for subagents; use getSessionId() for session ID. Hooks use this to distinguish subagent calls.
  agentType?: string // Subagent type name. For the main thread's --agent type, hooks fall back to getMainThreadAgentType().
  /** When true, canUseTool must always be called even when hooks auto-approve.
   *  Used by speculation for overlay file path rewriting. */
  requireCanUseTool?: boolean
  messages: Message[]
  /**
   * Index in `messages` where the current turn starts (the last real user
   * prompt). 0 when there is no meaningful turn boundary.
   */
  turnStartIndex: number
  fileReadingLimits?: {
    maxTokens?: number
    maxSizeBytes?: number
  }
  globLimits?: {
    maxResults?: number
  }
  /** Which side of web search / connector isolation this session is on */
  isolationLatch?: IsolationLatch
  toolDecisions?: Map<
    string,
    {
      source: string
      decision: 'accept' | 'reject'
      timestamp: number
    }
  >
  queryTracking?: QueryChainTracking
  toolUseId?: string
  criticalSystemReminder_EXPERIMENTAL?: string
  /** When true, preserve toolUseResult on messages even for subagents.
   * Used by in-process teammates whose transcripts are viewable by the user. */
  preserveToolUseResults?: boolean
  /** Set by the REPL screen and by AgentTool's fork path; runAgent copies
   * `override.replHydration` into the subagent context when given. The REPL
   * tool reads it when it creates a VM context. */
  replHydration?: ReplHydration
  /** Local denial tracking state for async subagents whose setAppState is
   *  isolated. Without this, the denial counter never accumulates and the
   *  fallback-to-prompting threshold is never reached. Mutable — the
   *  permissions code updates it in place. */
  localDenialTracking?: DenialTrackingState
  /**
   * Per-conversation-thread content replacement state for the tool result
   * budget. When present, query.ts applies the aggregate tool result budget.
   * Main thread: REPL provisions once (never resets — stale UUID keys
   * are inert). Subagents: createSubagentContext clones the parent's state
   * by default (cache-sharing forks need identical decisions), or
   * resumeAgentBackground threads one reconstructed from sidechain records.
   */
  contentReplacementState?: ContentReplacementState
  /**
   * Parent's rendered system prompt bytes, frozen at turn start.
   * Used by fork subagents to share the parent's prompt cache — re-calling
   * getSystemPrompt() at fork-spawn time can diverge (GrowthBook cold→warm)
   * and bust the cache. See forkSubagent.ts.
   */
  renderedSystemPrompt?: SystemPrompt
}

// Re-export ToolProgressData from centralized location
export type { ToolProgressData }

export type Progress = ToolProgressData | HookProgress

/** A notification a tool asks the host to show. */
export type ToolNotification = {
  type: 'notification'
  notification: Notification
}

/**
 * A state change reported as an event of the query stream, applied by the
 * stream's consumer.
 */
export type ToolStateEvent =
  | { type: 'set_expanded_view'; expandedView: AppState['expandedView'] }
  | { type: 'post_turn_summary'; value: AppState['postTurnSummary'] }
  | { type: 'active_goal'; value: AppState['activeGoal'] }
  | { type: 'set_in_progress_tool_use_ids'; op: InProgressToolUseIDsAction }

/** The events, other than progress, of tools and the query loop. */
export type ToolEvent = ToolNotification | ToolStateEvent

/**
 * Tool results that microcompaction cleared for a model request, yielded by the
 * query loop so that the host applies them to its messages
 */
export type HintClearsEvent = {
  type: 'hint_clears'
  ids: string[]
  contentById: Record<string, string>
}

/** /clear yields this before it moves to a new session ID */
export type ConversationResetEvent = {
  type: 'conversation_reset'
  newConversationId: UUID
}

/**
 * What a tool reports while it runs: progress to show with its tool use, or an
 * event for the consumers of the query stream.
 */
export type ToolProgress<P extends ToolProgressData> =
  | {
      type: 'progress'
      toolUseID: string
      data: P
    }
  | ToolEvent

export function filterToolProgressMessages(
  progressMessagesForMessage: ProgressMessage[],
): ProgressMessage<ToolProgressData>[] {
  return progressMessagesForMessage.filter(
    (msg): msg is ProgressMessage<ToolProgressData> =>
      msg.data?.type !== 'hook_progress',
  )
}

export type ToolResult<T> = {
  data: T
  newMessages?: (
    | UserMessage
    | AssistantMessage
    | AttachmentMessage
    | SystemMessage
  )[]
  newTools?: Tools
  // contextModifier is only honored for tools that aren't concurrency safe.
  contextModifier?: (context: ToolUseContext) => ToolUseContext
  /** Layers the tool adds to the context of the tool calls after it */
  contextLayers?: PermissionLayer[]
  /** MCP protocol metadata (structuredContent, _meta) to pass through to SDK consumers */
  mcpMeta?: {
    _meta?: Record<string, unknown>
    structuredContent?: Record<string, unknown>
  }
}

export type ToolCallProgress<P extends ToolProgressData = ToolProgressData> = (
  progress: ToolProgress<P>,
) => void

// Type for any schema that outputs an object with string keys
export type AnyObject = z.ZodType<{ [key: string]: unknown }>

/**
 * Checks if a tool matches the given name (primary name or alias).
 */
export function toolMatchesName(
  tool: { name: string; aliases?: string[] },
  name: string,
): boolean {
  return tool.name === name || (tool.aliases?.includes(name) ?? false)
}

// Per tool list: the name and alias lookup built for it, and whether it has been
// searched before. A list is scanned on its first search and indexed on the next.
const toolLookupsByList = new WeakMap<Tools, Map<string, Tool>>()
const searchedToolLists = new WeakSet<Tools>()

/** Indexes tools by name and alias; the first tool to claim a key keeps it. */
function buildToolLookup(tools: Tools): Map<string, Tool> {
  const lookup = new Map<string, Tool>()
  for (const tool of tools) {
    if (!lookup.has(tool.name)) lookup.set(tool.name, tool)
    if (tool.aliases) {
      for (const alias of tool.aliases) {
        if (!lookup.has(alias)) lookup.set(alias, tool)
      }
    }
  }
  return lookup
}

/**
 * Finds a tool by name or alias from a list of tools. A name that is a key of
 * `toolAliases` (the SDK alias map) is looked up as its target instead.
 */
export function findToolByName(
  tools: Tools,
  name: string,
  toolAliases?: Record<string, string>,
): Tool | undefined {
  const target =
    toolAliases && Object.hasOwn(toolAliases, name)
      ? toolAliases[name]
      : undefined
  if (target !== undefined && target !== name) {
    return findToolByName(tools, target)
  }
  const lookup = toolLookupsByList.get(tools)
  if (lookup) return lookup.get(name)
  if (searchedToolLists.has(tools)) {
    const built = buildToolLookup(tools)
    toolLookupsByList.set(tools, built)
    return built.get(name)
  }
  searchedToolLists.add(tools)
  return tools.find(t => toolMatchesName(t, name))
}

export type Tool<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = {
  /**
   * Optional aliases for backwards compatibility when a tool is renamed.
   * The tool can be looked up by any of these names in addition to its primary name.
   */
  aliases?: string[]
  /**
   * One-line capability phrase used by ToolSearch for keyword matching.
   * Helps the model find this tool via keyword search when it's deferred.
   * 3–10 words, no trailing period.
   * Prefer terms not already in the tool name (e.g. 'jupyter' for NotebookEdit).
   */
  searchHint?: string
  call(
    args: z.infer<Input>,
    context: ToolUseContext,
    canUseTool: CanUseToolFn,
    parentMessage: AssistantMessage,
    onProgress?: ToolCallProgress<P>,
  ): Promise<ToolResult<Output>>
  description(
    input: z.infer<Input>,
    options: {
      isNonInteractiveSession: boolean
      toolPermissionContext: ToolPermissionContext
      tools: Tools
    },
  ): Promise<string>
  readonly inputSchema: Input
  // Type for MCP tools that can specify their input schema directly in JSON Schema format
  // rather than converting from Zod schema
  readonly inputJSONSchema?: ToolInputJSONSchema
  // Optional because TungstenTool doesn't define this. TODO: Make it required.
  // When we do that, we can also go through and make this a bit more type-safe.
  outputSchema?: z.ZodType<unknown>
  inputsEquivalent?(a: z.infer<Input>, b: z.infer<Input>): boolean
  isConcurrencySafe(input: z.infer<Input>): boolean
  isEnabled(): boolean
  isReadOnly(input: z.infer<Input>): boolean
  /** Defaults to false. Only set when the tool performs irreversible operations (delete, overwrite, send). */
  isDestructive?(input: z.infer<Input>): boolean
  /**
   * What should happen when the user submits a new message while this tool
   * is running.
   *
   * - `'cancel'` — stop the tool and discard its result
   * - `'block'`  — keep running; the new message waits
   *
   * Defaults to `'block'` when not implemented.
   */
  interruptBehavior?(): 'cancel' | 'block'
  /**
   * Returns information about whether this tool use is a search or read operation
   * that should be collapsed into a condensed display in the UI. Examples include
   * file searching (Grep, Glob), file reading (Read), and bash commands like find,
   * grep, wc, etc.
   *
   * Returns an object indicating whether the operation is a search or read operation:
   * - `isSearch: true` for search operations (grep, find, glob patterns)
   * - `isRead: true` for read operations (cat, head, tail, file read)
   * - `isList: true` for directory-listing operations (ls, tree, du)
   * - All can be false if the operation shouldn't be collapsed
   */
  isSearchOrReadCommand?(input: z.infer<Input>): {
    isSearch: boolean
    isRead: boolean
    isList?: boolean
  }
  isOpenWorld?(input: z.infer<Input>): boolean
  requiresUserInteraction?(): boolean
  isMcp?: boolean
  isLsp?: boolean
  /**
   * When true, this tool is deferred (sent with defer_loading: true) and requires
   * ToolSearch to be used before it can be called.
   */
  readonly shouldDefer?: boolean
  /**
   * When true, this tool is never deferred — its full schema appears in the
   * initial prompt even when ToolSearch is enabled. For MCP tools, set via
   * `_meta['anthropic/alwaysLoad']`. Use for tools the model must see on
   * turn 1 without a ToolSearch round-trip.
   */
  readonly alwaysLoad?: boolean
  /**
   * For MCP tools: the server and tool names as received from the MCP server (unnormalized).
   * Present on all MCP tools regardless of whether `name` is prefixed (mcp__server__tool)
   * or unprefixed (CLAUDE_AGENT_SDK_MCP_NO_PREFIX mode).
   */
  mcpInfo?: {
    serverName: string
    /** The name the server reports in its `initialize` response. */
    serverInfoName?: string
    toolName: string
    execution?: ToolExecution
    /** The `role` of the server's config. */
    role?: 'comms'
    /** Organization cap on a claude.ai connector tool's permission. */
    effectiveMaxPermission?: 'allow' | 'ask' | 'blocked'
  }
  readonly name: string
  /**
   * Maximum size in characters for tool result before it gets persisted to disk.
   * When exceeded, the result is saved to a file and Claude receives a preview
   * with the file path instead of the full content.
   *
   * Set to Infinity for tools whose output must never be persisted (e.g. Read,
   * where persisting creates a circular Read→file→Read loop and the tool
   * already self-bounds via its own limits).
   */
  maxResultSizeChars: number
  /**
   * Ceiling for the persistence threshold; defaults to
   * DEFAULT_MAX_RESULT_SIZE_CHARS. Raised for MCP tools that declare a
   * maxResultSizeChars override in _meta.
   */
  persistenceThresholdCeiling?: number
  /**
   * When true, enables strict mode for this tool, which causes the API to
   * more strictly adhere to tool instructions and parameter schemas.
   * Only applied when the tengu_tool_pear is enabled.
   */
  readonly strict?: boolean

  /**
   * Called on copies of tool_use input before observers see it (SDK stream,
   * transcript, canUseTool, PreToolUse/PostToolUse hooks). Mutate in place
   * to add legacy/derived fields. Must be idempotent. The original API-bound
   * input is never mutated (preserves prompt cache). Not re-applied when a
   * hook/permission returns a fresh updatedInput — those own their shape.
   */
  backfillObservableInput?(input: Record<string, unknown>): void

  /**
   * Determines if this tool is allowed to run with this input in the current context.
   * It informs the model of why the tool use failed, and does not directly display any UI.
   * @param input
   * @param context
   */
  validateInput?(
    input: z.infer<Input>,
    context: ToolUseContext,
  ): Promise<ValidationResult>

  /**
   * Determines if the user is asked for permission. Only called after validateInput() passes.
   * General permission logic is in permissions.ts. This method contains tool-specific logic.
   * @param input
   * @param context
   */
  checkPermissions(
    input: z.infer<Input>,
    context: ToolUseContext,
  ): Promise<PermissionResult>

  // Optional method for tools that operate on a file path
  getPath?(input: z.infer<Input>): string

  /**
   * Prepare a matcher for hook `if` conditions (permission-rule patterns like
   * "git *" from "Bash(git *)"). Called once per hook-input pair; any
   * expensive parsing happens here. Returns a closure that is called per
   * hook pattern. If not implemented, only tool-name-level matching works.
   */
  preparePermissionMatcher?(
    input: z.infer<Input>,
  ): Promise<(pattern: string) => boolean>

  prompt(options: {
    getToolPermissionContext: () => Promise<ToolPermissionContext>
    tools: Tools
    agents: AgentDefinition[]
    allowedAgentTypes?: string[]
    model?: string
  }): Promise<string>
  userFacingName(input: Partial<z.infer<Input>> | undefined): string
  userFacingNameBackgroundColor?(
    input: Partial<z.infer<Input>> | undefined,
  ): keyof Theme | undefined
  /**
   * Transparent wrappers (e.g. REPL) delegate all rendering to their progress
   * handler, which emits native-looking blocks for each inner tool call.
   * The wrapper itself shows nothing.
   */
  isTransparentWrapper?(): boolean
  /**
   * Read by collapseForFocusView: the latest call of such a tool (and its
   * result) stays visible instead of folding into the focus-view summary.
   */
  briefStandalone?: boolean
  /**
   * Returns a short string summary of this tool use for display in compact views.
   * @param input The tool input
   * @returns A short string summary, or null to not display
   */
  getToolUseSummary?(input: Partial<z.infer<Input>> | undefined): string | null
  /**
   * Returns a human-readable present-tense activity description for spinner display.
   * Example: "Reading src/foo.ts", "Running bun test", "Searching for pattern"
   * @param input The tool input
   * @returns Activity description string, or null to fall back to tool name
   */
  getActivityDescription?(
    input: Partial<z.infer<Input>> | undefined,
  ): string | null
  /**
   * Returns a compact representation of this tool use for the auto-mode
   * security classifier. Examples: `ls -la` for Bash, `/tmp/x: new content`
   * for Edit. Return '' to skip this tool in the classifier transcript
   * (e.g. tools with no security relevance). May return an object to avoid
   * double-encoding when the caller JSON-wraps the value.
   */
  toAutoClassifierInput(input: z.infer<Input>): unknown
  mapToolResultToToolResultBlockParam(
    content: Output,
    toolUseID: string,
  ): ToolResultBlockParam
  /**
   * Optional. When omitted, the tool result renders nothing (same as returning
   * null). Omit for tools whose results are surfaced elsewhere (e.g., TodoWrite
   * updates the todo panel, not the transcript).
   */
  renderToolResultMessage?(
    content: Output,
    progressMessagesForMessage: ProgressMessage<P>[],
    options: {
      style?: 'condensed'
      theme: ThemeName
      tools: Tools
      verbose: boolean
      isTranscriptMode?: boolean
      isBriefOnly?: boolean
      /** Original tool_use input, when available. Useful for compact result
       * summaries that reference what was requested (e.g. "Sent to #foo"). */
      input?: unknown
    },
  ): React.ReactNode
  /**
   * Flattened text of what renderToolResultMessage shows IN TRANSCRIPT
   * MODE (verbose=true, isTranscriptMode=true). For transcript search
   * indexing: the index counts occurrences in this string, the highlight
   * overlay scans the actual screen buffer. For count ≡ highlight, this
   * must return the text that ends up visible — not the model-facing
   * serialization from mapToolResultToToolResultBlockParam (which adds
   * system-reminders, persisted-output wrappers).
   *
   * Chrome can be skipped (under-count is fine). "Found 3 files in 12ms"
   * isn't worth indexing. Phantoms are not fine — text that's claimed
   * here but doesn't render is a count≠highlight bug.
   *
   * Optional: omitted → field-name heuristic in transcriptSearch.ts.
   * Drift caught by test/utils/transcriptSearch.renderFidelity.test.tsx
   * which renders sample outputs and flags text that's indexed-but-not-
   * rendered (phantom) or rendered-but-not-indexed (under-count warning).
   */
  extractSearchText?(out: Output): string
  /**
   * Trim a stored tool result (toolUseResult) for old messages in long
   * sessions, e.g. dropping file contents. Return the input unchanged when
   * there is nothing to trim.
   */
  stripForStorage?(output: Output): Output
  /**
   * Render the tool use message. Note that `input` is partial because we render
   * the message as soon as possible, possibly before tool parameters have fully
   * streamed in.
   */
  renderToolUseMessage(
    input: Partial<z.infer<Input>>,
    options: { theme: ThemeName; verbose: boolean; commands?: Command[] },
  ): React.ReactNode
  /**
   * Returns true when the non-verbose rendering of this output is truncated
   * (i.e., clicking to expand would reveal more content). Gates
   * click-to-expand in fullscreen — only messages where verbose actually
   * shows more get a hover/click affordance. Unset means never truncated.
   * `columns` is the terminal width, for tools whose truncation depends on
   * wrapping.
   */
  isResultTruncated?(output: Output, options: { columns: number }): boolean
  /**
   * Renders an optional tag to display after the tool use message.
   * Used for additional metadata like timeout, model, resume ID, etc.
   * Returns null to not display anything.
   */
  renderToolUseTag?(input: Partial<z.infer<Input>>): React.ReactNode
  /**
   * Optional. When omitted, no progress UI is shown while the tool runs.
   */
  renderToolUseProgressMessage?(
    progressMessagesForMessage: ProgressMessage<P>[],
    options: {
      tools: Tools
      verbose: boolean
      terminalSize?: { columns: number; rows: number }
      inProgressToolCallCount?: number
      isTranscriptMode?: boolean
    },
  ): React.ReactNode
  renderToolUseQueuedMessage?(): React.ReactNode
  /**
   * Optional. When omitted, falls back to <FallbackToolUseRejectedMessage />.
   * Only define this for tools that need custom rejection UI (e.g., file edits
   * that show the rejected diff).
   */
  renderToolUseRejectedMessage?(
    input: z.infer<Input>,
    options: {
      columns: number
      messages: Message[]
      style?: 'condensed'
      theme: ThemeName
      tools: Tools
      verbose: boolean
      progressMessagesForMessage: ProgressMessage<P>[]
      isTranscriptMode?: boolean
    },
  ): React.ReactNode
  /**
   * Optional. When omitted, falls back to <FallbackToolUseErrorMessage />.
   * Only define this for tools that need custom error UI (e.g., search tools
   * that show "File not found" instead of the raw error).
   */
  renderToolUseErrorMessage?(
    result: ToolResultBlockParam['content'],
    options: {
      progressMessagesForMessage: ProgressMessage<P>[]
      tools: Tools
      verbose: boolean
      isTranscriptMode?: boolean
    },
  ): React.ReactNode

  /**
   * Renders multiple parallel instances of this tool as a group.
   * @returns React node to render, or null to fall back to individual rendering
   */
  /**
   * Renders multiple tool uses as a group (non-verbose mode only).
   * In verbose mode, individual tool uses render at their original positions.
   * @returns React node to render, or null to fall back to individual rendering
   */
  renderGroupedToolUse?(
    toolUses: Array<{
      param: ToolUseBlockParam
      isResolved: boolean
      isError: boolean
      isInProgress: boolean
      progressMessages: ProgressMessage<P>[]
      result?: {
        param: ToolResultBlockParam
        output: unknown
      }
    }>,
    options: {
      shouldAnimate: boolean
      tools: Tools
    },
  ): React.ReactNode | null
}

/**
 * A collection of tools. Use this type instead of `Tool[]` to make it easier
 * to track where tool sets are assembled, passed, and filtered across the codebase.
 */
export type Tools = readonly Tool[]

/**
 * Methods that `buildTool` supplies a default for. A `ToolDef` may omit these;
 * the resulting `Tool` always has them.
 */
type DefaultableToolKeys =
  | 'isEnabled'
  | 'isConcurrencySafe'
  | 'isReadOnly'
  | 'isDestructive'
  | 'checkPermissions'
  | 'toAutoClassifierInput'
  | 'userFacingName'

/**
 * Tool definition accepted by `buildTool`. Same shape as `Tool` but with the
 * defaultable methods optional — `buildTool` fills them in so callers always
 * see a complete `Tool`.
 */
export type ToolDef<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = Omit<Tool<Input, Output, P>, DefaultableToolKeys> &
  Partial<Pick<Tool<Input, Output, P>, DefaultableToolKeys>>

/**
 * Type-level spread mirroring `{ ...TOOL_DEFAULTS, ...def }`. For each
 * defaultable key: if D provides it (required), D's type wins; if D omits
 * it or has it optional (inherited from Partial<> in the constraint), the
 * default fills in. All other keys come from D verbatim — preserving arity,
 * optional presence, and literal types exactly as `satisfies Tool` did.
 */
type BuiltTool<D> = Omit<D, DefaultableToolKeys> & {
  [K in DefaultableToolKeys]-?: K extends keyof D
    ? undefined extends D[K]
      ? ToolDefaults[K]
      : D[K]
    : ToolDefaults[K]
}

/**
 * Build a complete `Tool` from a partial definition, filling in safe defaults
 * for the commonly-stubbed methods. All tool exports should go through this so
 * that defaults live in one place and callers never need `?.() ?? default`.
 *
 * Defaults (fail-closed where it matters):
 * - `isEnabled` → `true`
 * - `isConcurrencySafe` → `false` (assume not safe)
 * - `isReadOnly` → `false` (assume writes)
 * - `isDestructive` → `false`
 * - `checkPermissions` → `{ behavior: 'allow', updatedInput }` (defer to general permission system)
 * - `toAutoClassifierInput` → `''` (skip classifier — security-relevant tools must override)
 * - `userFacingName` → `name`
 */
const TOOL_DEFAULTS = {
  isEnabled: () => true,
  isConcurrencySafe: (_input?: unknown) => false,
  isReadOnly: (_input?: unknown) => false,
  isDestructive: (_input?: unknown) => false,
  checkPermissions: (
    input: { [key: string]: unknown },
    _ctx?: ToolUseContext,
  ): Promise<PermissionResult> =>
    Promise.resolve({ behavior: 'allow', updatedInput: input }),
  toAutoClassifierInput: (_input?: unknown) => '',
  userFacingName: (_input?: unknown) => '',
}

// The defaults type is the ACTUAL shape of TOOL_DEFAULTS (optional params so
// both 0-arg and full-arg call sites type-check — stubs varied in arity and
// tests relied on that), not the interface's strict signatures.
type ToolDefaults = typeof TOOL_DEFAULTS

// D infers the concrete object-literal type from the call site. The
// constraint provides contextual typing for method parameters; `any` in
// constraint position is structural and never leaks into the return type.
// BuiltTool<D> mirrors runtime `{...TOOL_DEFAULTS, ...def}` at the type level.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyToolDef = ToolDef<any, any, any>

export function buildTool<D extends AnyToolDef>(def: D): BuiltTool<D> {
  // The runtime merge copies def's own property descriptors over the
  // defaults, so getters in def stay getters instead of being evaluated by a
  // spread; the `as` bridges the gap between the structural-any constraint
  // and the precise BuiltTool<D> return. The type semantics are proven by the
  // 0-error typecheck across all 60+ tools.
  return Object.defineProperties(
    {
      ...TOOL_DEFAULTS,
      userFacingName: () => def.name,
    },
    Object.getOwnPropertyDescriptors(def),
  ) as BuiltTool<D>
}
