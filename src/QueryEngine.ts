import { feature } from 'bun:bundle'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { UUID } from 'crypto'
import { randomUUID } from 'crypto'
import last from 'lodash-es/last.js'
import {
  getSessionId,
  isSessionPersistenceDisabled,
} from 'src/bootstrap/state.js'
import type {
  PermissionMode,
  SDKCompactBoundaryMessage,
  SDKMessage,
  SDKPermissionDenial,
  SDKStatus,
  SDKUserMessageReplay,
} from 'src/entrypoints/agentSdkTypes.js'
import { accumulateUsage, updateUsage } from 'src/services/api/claude.js'
import type { NonNullableUsage } from 'src/services/api/logging.js'
import { EMPTY_USAGE } from 'src/services/api/logging.js'
import { applyMessageOp } from 'src/utils/messageOps.js'
import type { Command } from './commands.js'
import { getSlashCommandToolSkills } from './commands.js'
import {
  LOCAL_COMMAND_STDERR_TAG,
  LOCAL_COMMAND_STDOUT_TAG,
} from './constants/xml.js'
import {
  getModelUsage,
  getTotalAPIDuration,
  getTotalCost,
} from './cost-tracker.js'
import type { CanUseToolFn } from './hooks/useCanUseTool.js'
import { stripAnsi } from './ink/stripAnsi.js'
import { loadMemoryPrompt } from './memdir/memdir.js'
import { createMemorySelector } from './memdir/memorySelector.js'
import { hasAutoMemPathOverride } from './memdir/paths.js'
import { query } from './query.js'
import type { Terminal } from './query/transitions.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from './services/analytics/index.js'
import { categorizeRetryableAPIError } from './services/api/errors.js'
import type { MCPServerConnection } from './services/mcp/types.js'
import {
  createIsolationLatch,
  type IsolationLatch,
} from './services/tools/toolIsolationLatch.js'
import type { AppState } from './state/AppStateStore.js'
import {
  findToolByName,
  type Tool,
  type Tools,
  type ToolUseContext,
  toolMatchesName,
} from './Tool.js'
import type { AgentDefinition } from './tools/AgentTool/loadAgentsDir.js'
import { SYNTHETIC_OUTPUT_TOOL_NAME } from './tools/SyntheticOutputTool/SyntheticOutputTool.js'
import type { Message, MessageOrigin } from './types/message.js'
import {
  getPluginErrorMessage,
  isInitPluginError,
} from './types/plugin.js'
import type { OrphanedPermission } from './types/textInputTypes.js'
import type { InboundAttachment } from './bridge/inboundAttachments.js'
import type { HookDeferredToolAttachment } from './utils/attachments.js'
import { createAbortController } from './utils/abortController.js'
import { createAgentLifecycle } from './utils/agentLifecycle.js'
import {
  type AttributionOp,
  applyAttributionOpToState,
} from './utils/commitAttribution.js'
import { getCwd } from './utils/cwd.js'
import { logForDebugging } from './utils/debug.js'
import { isBareMode, isEnvTruthy } from './utils/envUtils.js'
import { getFastModeState } from './utils/fastMode.js'
import {
  applyFileHistoryOpToState,
  type FileHistoryOp,
  fileHistoryEnabled,
  fileHistoryMakeSnapshot,
} from './utils/fileHistory.js'
import {
  cloneFileStateCache,
  type FileStateCache,
} from './utils/fileStateCache.js'
import { headlessProfilerCheckpoint } from './utils/headlessProfiler.js'
import { registerStructuredOutputEnforcement } from './utils/hooks/hookHelpers.js'
import { createSessionHooksRegistry } from './utils/hooks/sessionHooks.js'
import { getInMemoryErrors } from './utils/log.js'
import { countToolCalls, SYNTHETIC_MESSAGES } from './utils/messages.js'
import {
  getMainLoopModel,
  getRuntimeMainLoopModel,
  parseUserSpecifiedModel,
} from './utils/model/model.js'
import { loadAllPluginsCacheOnly } from './utils/plugins/pluginLoader.js'
import {
  type ProcessUserInputContext,
  processUserInput,
} from './utils/processUserInput/processUserInput.js'
import { fetchSystemPromptParts } from './utils/queryContext.js'
import { setCwd } from './utils/Shell.js'
import {
  registerMemoryAttribution,
  unregisterMemoryAttribution,
} from './utils/sdkMemoryTelemetry.js'
import {
  flushSessionStorage,
  isChainParticipant,
  isLoggableMessage,
  recordTranscript,
  transcriptCursorEnd,
} from './utils/sessionStorage.js'
import { getConfigSetting } from './utils/settings/configSettings.js'
import { mergeStandaloneAgentContext } from './utils/standaloneAgent.js'
import { profileCheckpoint } from './utils/startupProfiler.js'
import { createTeammateColors } from './utils/swarm/teammateColors.js'
import { asSystemPrompt } from './utils/systemPromptType.js'
import { resolveThemeSetting } from './utils/systemTheme.js'
import { createTaskRegistry } from './utils/task/framework.js'
import {
  shouldEnableThinkingByDefault,
  type ThinkingConfig,
} from './utils/thinking.js'
import { abortSpeculation } from './services/PromptSuggestion/speculation.js'
import { createReplContextSetter } from './state/replContexts.js'
import { makeSetWebBrowserSlice } from './state/webBrowserState.js'
import { createClassifierApprovalsSetter } from './utils/classifierApprovals.js'
import type { SessionState } from './utils/sessionState.js'
import type { TmuxSocket } from './utils/tmuxSocket.js'

// Lazy: MessageSelector.tsx pulls React/ink; only needed for message filtering at query time
/* eslint-disable @typescript-eslint/no-require-imports */
const messageSelector =
  (): typeof import('src/components/MessageSelector.js') =>
    require('src/components/MessageSelector.js')

import {
  localCommandOutputToSDKAssistantMessage,
  toSDKCompactMetadata,
} from './utils/messages/mappers.js'
import { buildMemoryRecallMessage } from './utils/messages/memoryRecall.js'
import {
  buildSystemInitMessage,
  sdkCompatToolName,
} from './utils/messages/systemInit.js'
import {
  getScratchpadDir,
  isScratchpadEnabled,
} from './utils/permissions/filesystem.js'
/* eslint-enable @typescript-eslint/no-require-imports */
import {
  handleOrphanedPermission,
  isResultSuccessful,
  normalizeMessage,
  resumeDeferredTool,
} from './utils/queryHelpers.js'

// Dead code elimination: conditional import for coordinator mode
/* eslint-disable @typescript-eslint/no-require-imports */
const getCoordinatorUserContext: (
  mcpClients: ReadonlyArray<{ name: string }>,
  scratchpadDir?: string,
) => { [k: string]: string } = feature('COORDINATOR_MODE')
  ? require('./coordinator/coordinatorMode.js').getCoordinatorUserContext
  : () => ({})
/* eslint-enable @typescript-eslint/no-require-imports */

// Dead code elimination: conditional import for snip compaction
/* eslint-disable @typescript-eslint/no-require-imports */
const snipModule = feature('HISTORY_SNIP')
  ? (require('./services/compact/snipCompact.js') as typeof import('./services/compact/snipCompact.js'))
  : null
const snipProjection = feature('HISTORY_SNIP')
  ? (require('./services/compact/snipProjection.js') as typeof import('./services/compact/snipProjection.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

export type QueryEngineConfig = {
  cwd: string
  tools: Tools
  refreshTools?: () => Tools
  refreshMcpClients?: () => MCPServerConnection[]
  commands: Command[]
  mcpClients: MCPServerConnection[]
  agents: AgentDefinition[]
  /** `Agent(...)` restriction of the main thread agent */
  allowedAgentTypes?: string[]
  canUseTool: CanUseToolFn
  getAppState: () => AppState
  setAppState: (f: (prev: AppState) => AppState) => void
  initialMessages?: Message[]
  readFileCache: FileStateCache
  /** Session-scoped env vars for shell commands (ToolUseContext.sessionEnvVars). */
  sessionEnvVars?: Map<string, string>
  /** ToolUseContext.tmuxSocket for shell commands. */
  tmuxSocket?: TmuxSocket
  /** ToolUseContext.isolationLatch; a fresh one is created when not given. */
  isolationLatch?: IsolationLatch
  customSystemPrompt?: string | string[]
  appendSystemPrompt?: string
  planModeInstructions?: string
  appendSubagentSystemPrompt?: string
  excludeDynamicSections?: boolean
  userSpecifiedModel?: string
  fallbackModel?: string
  thinkingConfig?: ThinkingConfig
  maxTurns?: number
  maxBudgetUsd?: number
  taskBudget?: { total: number }
  jsonSchema?: Record<string, unknown>
  verbose?: boolean
  replayUserMessages?: boolean
  /** Handler for URL elicitations triggered by MCP tool -32042 errors. */
  handleElicitation?: ToolUseContext['handleElicitation']
  onCommandLifecycle?: ToolUseContext['onCommandLifecycle']
  sessionState?: SessionState
  includePartialMessages?: boolean
  /** Also report subagent text and thinking blocks as agent progress */
  forwardSubagentText?: boolean
  setSDKStatus?: ToolUseContext['setSDKStatus']
  abortController?: AbortController
  orphanedPermission?: OrphanedPermission
  /**
   * Tool call deferred by a PreToolUse hook in the session being resumed.
   * Re-run through PreToolUse on the first submitMessage().
   */
  deferredToolUse?: HookDeferredToolAttachment
  /**
   * Snip-boundary handler: receives each yielded system message plus the
   * current mutableMessages store. Returns undefined if the message is not a
   * snip boundary; otherwise returns the replayed snip result. Injected by
   * ask() when HISTORY_SNIP is enabled so feature-gated strings stay inside
   * the gated module (keeps QueryEngine free of excluded strings and testable
   * despite feature() returning false under bun test). SDK-only: the REPL
   * keeps full history for UI scrollback and projects on demand via
   * projectSnippedView; QueryEngine truncates here to bound memory in long
   * headless sessions (no UI to preserve).
   */
  snipReplay?: (
    yieldedSystemMsg: Message,
    store: Message[],
  ) => { messages: Message[]; executed: boolean } | undefined
}

/**
 * QueryEngine owns the query lifecycle and session state for a conversation.
 * It extracts the core logic from ask() into a standalone class that can be
 * used by both the headless/SDK path and (in a future phase) the REPL.
 *
 * One QueryEngine per conversation. Each submitMessage() call starts a new
 * turn within the same conversation. State (messages, file cache, usage, etc.)
 * persists across turns.
 */
export class QueryEngine {
  private config: QueryEngineConfig
  private mutableMessages: Message[]
  private abortController: AbortController
  private permissionDenials: SDKPermissionDenial[]
  private totalUsage: NonNullableUsage
  private hasHandledOrphanedPermission = false
  private hasHandledDeferredToolResume = false
  private readFileState: FileStateCache
  // Turn-scoped skill discovery tracking (feeds was_discovered on
  // tengu_skill_tool_invocation). Must persist across the two
  // processUserInputContext rebuilds inside submitMessage, but is cleared
  // at the start of each submitMessage to avoid unbounded growth across
  // many turns in SDK mode.
  private discoveredSkillNames = new Set<string>()
  private discoveredRemoteSkills = new Map<string, unknown>()
  private loadedNestedMemoryPaths = new Set<string>()
  private sessionEnvVars: Map<string, string>
  private tmuxSocket: TmuxSocket | undefined
  private isolationLatch: IsolationLatch
  private memorySelector = createMemorySelector()
  // What this engine holds, as registered for the memory summary
  private messagesAttributor: () => { entries: number }
  private fileStateAttributor: () => { entries: number; bytes: number }

  constructor(config: QueryEngineConfig) {
    this.config = config
    this.mutableMessages = config.initialMessages ?? []
    this.abortController = config.abortController ?? createAbortController()
    this.permissionDenials = []
    this.readFileState = config.readFileCache
    this.sessionEnvVars = config.sessionEnvVars ?? new Map()
    this.tmuxSocket = config.tmuxSocket
    this.isolationLatch = config.isolationLatch ?? createIsolationLatch()
    this.totalUsage = EMPTY_USAGE
    this.messagesAttributor = () => ({
      entries: this.mutableMessages.length,
    })
    this.fileStateAttributor = () => ({
      entries: this.readFileState.size,
      bytes: this.readFileState.calculatedSize,
    })
    registerMemoryAttribution('messages', this.messagesAttributor)
    registerMemoryAttribution('file_state_cache', this.fileStateAttributor)
  }

  async *submitMessage(
    prompt: string | ContentBlockParam[],
    options?: {
      uuid?: string
      isMeta?: boolean
      shouldQuery?: boolean
      stopHookActive?: boolean
      fileAttachments?: InboundAttachment[]
      origin?: MessageOrigin
      clientPlatform?: string
    },
  ): AsyncGenerator<SDKMessage, void, unknown> {
    const {
      cwd,
      commands,
      tools,
      refreshTools,
      refreshMcpClients,
      mcpClients,
      verbose = false,
      thinkingConfig,
      maxTurns,
      maxBudgetUsd,
      taskBudget,
      canUseTool,
      customSystemPrompt,
      appendSystemPrompt,
      planModeInstructions,
      appendSubagentSystemPrompt,
      excludeDynamicSections,
      userSpecifiedModel,
      fallbackModel,
      jsonSchema,
      getAppState,
      setAppState,
      replayUserMessages = false,
      includePartialMessages = false,
      forwardSubagentText = false,
      agents = [],
      allowedAgentTypes,
      setSDKStatus,
      orphanedPermission,
      deferredToolUse,
    } = this.config

    this.discoveredSkillNames.clear()
    setCwd(cwd)
    const persistSession = !isSessionPersistenceDisabled()
    const startTime = Date.now()
    // First assistant message of this turn (tengu_sdk_ttft)
    let firstAssistantMessageAt = 0

    // Track denials for SDK reporting, once per tool_use_id. Shared by the
    // canUseTool wrapper and ToolUseContext.onPermissionDenial (non-allow
    // decisions from toolExecution, including PreToolUse hook denials).
    const recordPermissionDenial = (
      tool: Tool,
      toolUseID: string,
      input: Record<string, unknown>,
    ) => {
      if (this.permissionDenials.some(d => d.tool_use_id === toolUseID)) return
      this.permissionDenials.push({
        tool_name: sdkCompatToolName(tool.name),
        tool_use_id: toolUseID,
        tool_input: input,
      })
    }

    // Wrap canUseTool to track permission denials
    const wrappedCanUseTool: CanUseToolFn = async (
      tool,
      input,
      toolUseContext,
      assistantMessage,
      toolUseID,
      forceDecision,
    ) => {
      const result = await canUseTool(
        tool,
        input,
        toolUseContext,
        assistantMessage,
        toolUseID,
        forceDecision,
      )

      if (result.behavior !== 'allow') {
        recordPermissionDenial(tool, toolUseID, input)
      }

      return result
    }

    const initialAppState = getAppState()
    const initialMainLoopModel = userSpecifiedModel
      ? parseUserSpecifiedModel(userSpecifiedModel)
      : getMainLoopModel()
    const runtimeMainLoopModel = getRuntimeMainLoopModel({
      permissionMode: initialAppState.toolPermissionContext.mode,
      mainLoopModel: initialMainLoopModel,
    })

    const initialThinkingConfig: ThinkingConfig = thinkingConfig
      ? thinkingConfig
      : shouldEnableThinkingByDefault() !== false
        ? { type: 'adaptive' }
        : { type: 'disabled' }

    headlessProfilerCheckpoint('before_getSystemPrompt')
    const {
      defaultSystemPrompt,
      userContext: baseUserContext,
      systemContext,
    } = await fetchSystemPromptParts({
      tools,
      mainLoopModel: runtimeMainLoopModel,
      additionalWorkingDirectories: Array.from(
        initialAppState.toolPermissionContext.additionalWorkingDirectories.keys(),
      ),
      customSystemPrompt,
      excludeDynamicSections,
      cacheBreakerPhrase: initialAppState.cacheBreakerPhrase,
    })
    headlessProfilerCheckpoint('after_getSystemPrompt')
    const userContext = {
      ...baseUserContext,
      ...getCoordinatorUserContext(
        mcpClients,
        isScratchpadEnabled() ? getScratchpadDir() : undefined,
      ),
    }

    // When an SDK caller provides a custom system prompt AND has set
    // CLAUDE_COWORK_MEMORY_PATH_OVERRIDE, inject the memory-mechanics prompt.
    // The env var is an explicit opt-in signal — the caller has wired up
    // a memory directory and needs Claude to know how to use it (which
    // Write/Edit tools to call, MEMORY.md filename, loading semantics).
    // The caller can layer their own policy text via appendSystemPrompt.
    const memoryMechanicsPrompt =
      customSystemPrompt !== undefined && hasAutoMemPathOverride()
        ? await loadMemoryPrompt(runtimeMainLoopModel)
        : null

    const systemPrompt = asSystemPrompt([
      ...(typeof customSystemPrompt === 'string'
        ? [customSystemPrompt]
        : Array.isArray(customSystemPrompt)
          ? customSystemPrompt
          : defaultSystemPrompt),
      ...(memoryMechanicsPrompt ? [memoryMechanicsPrompt] : []),
      ...(appendSystemPrompt ? [appendSystemPrompt] : []),
    ])

    // Register function hook for structured output enforcement
    const hasStructuredOutputTool = tools.some(t =>
      toolMatchesName(t, SYNTHETIC_OUTPUT_TOOL_NAME),
    )
    if (jsonSchema && hasStructuredOutputTool) {
      registerStructuredOutputEnforcement(setAppState, getSessionId())
    }

    let processUserInputContext: ProcessUserInputContext = {
      messages: this.mutableMessages,
      turnStartIndex: 0,
      // Slash commands that mutate the message array (e.g. /force-snip)
      // call setMessages(fn).  In interactive mode this writes back to
      // AppState; in print mode we write back to mutableMessages so the
      // rest of the query loop (push at :389, snapshot at :392) sees
      // the result.  The contents are replaced in place, so a caller holding
      // the same array (see ask()) sees it too.  The second
      // processUserInputContext below (after slash-command processing) keeps
      // the no-op — nothing else calls setMessages past that point.
      setMessages: fn => {
        const next = fn(this.mutableMessages)
        if (next !== this.mutableMessages) {
          this.mutableMessages.length = 0
          this.mutableMessages.push(...next)
        }
      },
      applyMessageOp: op => {
        const next = applyMessageOp(this.mutableMessages, op)
        if (next !== this.mutableMessages) {
          this.mutableMessages.length = 0
          this.mutableMessages.push(...next)
        }
      },
      onChangeAPIKey: () => {},
      onPermissionDenial: recordPermissionDenial,
      handleElicitation: this.config.handleElicitation,
      onCommandLifecycle: this.config.onCommandLifecycle,
      sessionState: this.config.sessionState,
      options: {
        commands,
        debug: false, // we use stdout, so don't want to clobber it
        tools,
        refreshTools,
        refreshMcpClients,
        verbose,
        mainLoopModel: initialMainLoopModel,
        thinkingConfig: initialThinkingConfig,
        mcpClients,
        mcpResources: {},
        ideInstallationStatus: null,
        isNonInteractiveSession: true,
        customSystemPrompt,
        appendSystemPrompt,
        planModeInstructions,
        appendSubagentSystemPrompt,
        agentDefinitions: {
          activeAgents: agents,
          allAgents: [],
          allowedAgentTypes,
        },
        theme: resolveThemeSetting(getConfigSetting('theme', 'dark').value),
        maxBudgetUsd,
        messageClientPlatform: options?.clientPlatform,
        forwardSubagentText,
      },
      getAppState,
      setAppState,
      getToolPermissionContext: () => getAppState().toolPermissionContext,
      getEffortValue: () => getAppState().effortValue,
      getAutoCompactWindow: () => getAppState().autoCompactWindow,
      getFastMode: () => getAppState().fastMode,
      getCacheBreakerPhrase: () => getAppState().cacheBreakerPhrase,
      getMcp: () => getAppState().mcp,
      getWebBrowser: () => getAppState().webBrowser,
      getComputerUseMcpState: () => getAppState().computerUseMcpState,
      setActiveGoal: goal =>
        setAppState(prev =>
          prev.activeGoal === goal ? prev : { ...prev, activeGoal: goal },
        ),
      setCacheBreakerPhrase: phrase =>
        setAppState(prev =>
          prev.cacheBreakerPhrase === phrase
            ? prev
            : { ...prev, cacheBreakerPhrase: phrase },
        ),
      setEffortValue: value =>
        setAppState(prev =>
          prev.effortValue === value
            ? prev
            : { ...prev, effortValue: value },
        ),
      setAutoCompactWindow: window =>
        setAppState(prev =>
          prev.autoCompactWindow === window
            ? prev
            : { ...prev, autoCompactWindow: window },
        ),
      setBriefTranscript: brief =>
        setAppState(prev =>
          prev.briefTranscript === brief
            ? prev
            : { ...prev, briefTranscript: brief },
        ),
      setIsBriefOnly: briefOnly =>
        setAppState(prev =>
          prev.isBriefOnly === briefOnly
            ? prev
            : { ...prev, isBriefOnly: briefOnly },
        ),
      setExpandedView: view =>
        setAppState(prev =>
          prev.expandedView === view
            ? prev
            : { ...prev, expandedView: view },
        ),
      setPostTurnSummary: summary =>
        setAppState(prev =>
          prev.postTurnSummary === summary
            ? prev
            : { ...prev, postTurnSummary: summary },
        ),
      setStandaloneAgentContext: patch =>
        setAppState(prev => mergeStandaloneAgentContext(prev, patch)),
      setToolPermissionContext: update =>
        setAppState(prev => {
          const next =
            typeof update === 'function'
              ? update(prev.toolPermissionContext)
              : update
          return prev.toolPermissionContext === next
            ? prev
            : { ...prev, toolPermissionContext: next }
        }),
      taskRegistry: createTaskRegistry(getAppState, setAppState),
      sessionHooksRegistry: createSessionHooksRegistry(setAppState),
      setClassifierApprovals: createClassifierApprovalsSetter(setAppState),
      getReplContexts: () => getAppState().replContexts,
      setReplContext: createReplContextSetter(setAppState),
      setWebBrowserSlice: makeSetWebBrowserSlice(setAppState),
      abortSpeculation: () => abortSpeculation(setAppState),
      agentLifecycle: createAgentLifecycle(setAppState),
      teammateColors: createTeammateColors(getAppState, setAppState),
      abortController: this.abortController,
      readFileState: this.readFileState,
      nestedMemoryAttachmentTriggers: new Set<string>(),
      loadedNestedMemoryPaths: this.loadedNestedMemoryPaths,
      sessionEnvVars: this.sessionEnvVars,
      tmuxSocket: this.tmuxSocket,
      dynamicSkillDirTriggers: new Set<string>(),
      discoveredSkillNames: this.discoveredSkillNames,
      discoveredRemoteSkills: this.discoveredRemoteSkills,
      memorySelector: this.memorySelector,
      isolationLatch: this.isolationLatch,
      setInProgressToolUseIDs: () => {},
      addResponseLength: () => {},
      resetResponseLength: () => {},
      getFileHistoryState: () => getAppState().fileHistory,
      applyFileHistoryOp: (op: FileHistoryOp) => {
        setAppState(prev => {
          const updated = applyFileHistoryOpToState(prev.fileHistory, op)
          if (updated === prev.fileHistory) return prev
          return { ...prev, fileHistory: updated }
        })
      },
      applyAttributionOp: (op: AttributionOp) => {
        setAppState(prev => {
          const updated = applyAttributionOpToState(prev.attribution, op)
          if (updated === prev.attribution) return prev
          return { ...prev, attribution: updated }
        })
      },
      setSDKStatus,
    }

    // Handle orphaned permission (only once per engine lifetime)
    if (orphanedPermission && !this.hasHandledOrphanedPermission) {
      this.hasHandledOrphanedPermission = true
      for await (const message of handleOrphanedPermission(
        orphanedPermission,
        tools,
        this.mutableMessages,
        processUserInputContext,
      )) {
        yield message
      }
    }

    // Resume a tool call deferred by a PreToolUse hook (only once per engine
    // lifetime). The tool goes back through PreToolUse; if a hook defers it
    // again, the turn ends right here with stop_reason "tool_deferred".
    if (deferredToolUse && !this.hasHandledDeferredToolResume) {
      this.hasHandledDeferredToolResume = true
      if (!findToolByName(tools, deferredToolUse.toolName)) {
        logForDebugging(
          `Deferred tool resume: tool '${deferredToolUse.toolName}' is no longer available (MCP server disconnected or tool removed)`,
          { level: 'warn' },
        )
        yield {
          type: 'result',
          subtype: 'success',
          is_error: true,
          duration_ms: Date.now() - startTime,
          duration_api_ms: getTotalAPIDuration(),
          num_turns: this.mutableMessages.length,
          result: '',
          stop_reason: 'tool_deferred_unavailable',
          session_id: getSessionId(),
          total_cost_usd: getTotalCost(),
          usage: this.totalUsage,
          modelUsage: getModelUsage(),
          permission_denials: this.permissionDenials,
          deferred_tool_use: {
            id: deferredToolUse.toolUseID,
            name: deferredToolUse.toolName,
            input: deferredToolUse.toolInput,
          },
          fast_mode_state: getFastModeState(
            initialMainLoopModel,
            initialAppState.fastMode,
          ),
          origin: options?.origin,
          uuid: randomUUID(),
        }
        return
      }
      let deferredAgain: HookDeferredToolAttachment | undefined
      for await (const message of resumeDeferredTool(
        deferredToolUse,
        wrappedCanUseTool,
        this.mutableMessages,
        processUserInputContext,
      )) {
        const attachment =
          'attachment' in message
            ? (message.attachment as { type?: string } | undefined)
            : undefined
        if (attachment?.type === 'hook_deferred_tool') {
          deferredAgain = attachment as HookDeferredToolAttachment
        }
        yield message
      }
      if (deferredAgain) {
        if (persistSession) {
          await recordTranscript(this.mutableMessages)
        }
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          duration_ms: Date.now() - startTime,
          duration_api_ms: getTotalAPIDuration(),
          num_turns: this.mutableMessages.length,
          result: '',
          stop_reason: 'tool_deferred',
          session_id: getSessionId(),
          total_cost_usd: getTotalCost(),
          usage: this.totalUsage,
          modelUsage: getModelUsage(),
          permission_denials: this.permissionDenials,
          deferred_tool_use: {
            id: deferredAgain.toolUseID,
            name: deferredAgain.toolName,
            input: deferredAgain.toolInput,
          },
          fast_mode_state: getFastModeState(
            initialMainLoopModel,
            initialAppState.fastMode,
          ),
          origin: options?.origin,
          uuid: randomUUID(),
        }
        return
      }
    }

    // Timed for the first processed input only
    const firstInput = profileCheckpoint('before_processUserInput', {
      once: true,
    })
    const {
      messages: messagesFromUserInput,
      shouldQuery: userInputShouldQuery,
      allowedTools,
      model: modelFromUserInput,
      resultText,
    } = await processUserInput({
      input: prompt,
      mode: 'prompt',
      setToolJSX: () => {},
      context: {
        ...processUserInputContext,
        messages: this.mutableMessages,
      },
      messages: this.mutableMessages,
      uuid: options?.uuid,
      isMeta: options?.isMeta,
      shouldQuery: options?.shouldQuery,
      querySource: 'sdk',
    })
    if (firstInput) profileCheckpoint('after_processUserInput')
    const shouldQuery = userInputShouldQuery && options?.shouldQuery !== false
    if (options?.origin) {
      for (const msg of messagesFromUserInput) {
        if (msg.type === 'user') msg.origin = options.origin
      }
    }

    // Push new messages, including user input and any attachments
    this.mutableMessages.push(...messagesFromUserInput)

    // Update params to reflect updates from processing /slash commands
    const messages = [...this.mutableMessages]

    // Incremental transcript writes: `messages` only grows between compact
    // boundaries, so hand recordTranscript just the not-yet-recorded tail
    // plus the parent uuid from the previous slice, instead of re-scanning
    // the whole conversation on every message (quadratic on long sessions).
    // Assistant messages still streaming (stop_reason null) are held back
    // until message_delta brings the final usage; `final` writes everything.
    let recordedCount = 0
    let lastParentUuid: UUID | undefined
    let cursorScanStart = messages.length
    const recordNewMessages = (final = false): Promise<UUID | null> => {
      const start = recordedCount
      const end = transcriptCursorEnd(
        messages,
        Math.max(start, cursorScanStart),
        !final,
      )
      if (start >= end) return Promise.resolve(null)
      const slice =
        start === 0 && end === messages.length
          ? messages
          : messages.slice(start, end)
      recordedCount = end
      const parentHint = lastParentUuid
      for (let i = slice.length - 1; i >= 0; i--) {
        const m = slice[i]!
        if (isLoggableMessage(m) && isChainParticipant(m)) {
          lastParentUuid = m.uuid as UUID
          break
        }
      }
      // Full array as REPL-id context (tool_use and tool_result may land in
      // different slices)
      return recordTranscript(slice, undefined, parentHint, messages)
    }

    // Persist the user's message(s) to transcript BEFORE entering the query
    // loop. The for-await below only calls recordTranscript when ask() yields
    // an assistant/user/compact_boundary message — which doesn't happen until
    // the API responds. If the process is killed before that (e.g. user clicks
    // Stop in cowork seconds after send), the transcript is left with only
    // queue-operation entries; getLastSessionLog filters those out, returns
    // null, and --resume fails with "No conversation found". Writing now makes
    // the transcript resumable from the point the user message was accepted,
    // even if no API response ever arrives.
    //
    // --bare / SIMPLE: fire-and-forget. Scripted calls don't --resume after
    // kill-mid-request. The await is ~4ms on SSD, ~30ms under disk contention
    // — the single largest controllable critical-path cost after module eval.
    // Transcript is still written (for post-hoc debugging); just not blocking.
    if (persistSession && messagesFromUserInput.length > 0) {
      const transcriptPromise = recordNewMessages()
      if (isBareMode()) {
        void transcriptPromise
      } else {
        await transcriptPromise
        if (
          isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
          isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
        ) {
          await flushSessionStorage()
        }
      }
    }

    // Filter messages that should be acknowledged after transcript
    const replayableMessages = messagesFromUserInput.filter(
      msg =>
        (msg.type === 'user' &&
          !msg.isMeta && // Skip synthetic caveat messages
          !msg.toolUseResult && // Skip tool results (they'll be acked from query)
          messageSelector().selectableUserMessagesFilter(msg)) || // Skip non-user-authored messages (task notifications, etc.)
        (msg.type === 'system' && msg.subtype === 'compact_boundary'), // Always ack compact boundaries
    )
    const messagesToAck = replayUserMessages ? replayableMessages : []

    // Update the ToolPermissionContext based on user input processing (as necessary)
    setAppState(prev => ({
      ...prev,
      toolPermissionContext: {
        ...prev.toolPermissionContext,
        alwaysAllowRules: {
          ...prev.toolPermissionContext.alwaysAllowRules,
          command: allowedTools,
        },
      },
    }))

    const mainLoopModel = modelFromUserInput ?? initialMainLoopModel
    const activeSkill = processUserInputContext.options.activeSkill

    // Recreate after processing the prompt to pick up updated messages and
    // model (from slash commands).
    processUserInputContext = {
      messages,
      turnStartIndex: 0,
      setMessages: () => {},
      applyMessageOp: () => {},
      onChangeAPIKey: () => {},
      onPermissionDenial: recordPermissionDenial,
      handleElicitation: this.config.handleElicitation,
      onCommandLifecycle: this.config.onCommandLifecycle,
      sessionState: this.config.sessionState,
      options: {
        commands,
        debug: false,
        tools,
        refreshTools,
        refreshMcpClients,
        verbose,
        mainLoopModel,
        thinkingConfig: initialThinkingConfig,
        mcpClients,
        mcpResources: {},
        ideInstallationStatus: null,
        isNonInteractiveSession: true,
        customSystemPrompt,
        appendSystemPrompt,
        planModeInstructions,
        appendSubagentSystemPrompt,
        theme: resolveThemeSetting(getConfigSetting('theme', 'dark').value),
        agentDefinitions: {
          activeAgents: agents,
          allAgents: [],
          allowedAgentTypes,
        },
        maxBudgetUsd,
        messageClientPlatform: options?.clientPlatform,
        forwardSubagentText,
        activeSkill,
      },
      getAppState,
      setAppState,
      getToolPermissionContext: () => getAppState().toolPermissionContext,
      getEffortValue: () => getAppState().effortValue,
      getAutoCompactWindow: () => getAppState().autoCompactWindow,
      getFastMode: () => getAppState().fastMode,
      getCacheBreakerPhrase: () => getAppState().cacheBreakerPhrase,
      getMcp: () => getAppState().mcp,
      getWebBrowser: () => getAppState().webBrowser,
      getComputerUseMcpState: () => getAppState().computerUseMcpState,
      setActiveGoal: goal =>
        setAppState(prev =>
          prev.activeGoal === goal ? prev : { ...prev, activeGoal: goal },
        ),
      setCacheBreakerPhrase: phrase =>
        setAppState(prev =>
          prev.cacheBreakerPhrase === phrase
            ? prev
            : { ...prev, cacheBreakerPhrase: phrase },
        ),
      setEffortValue: value =>
        setAppState(prev =>
          prev.effortValue === value
            ? prev
            : { ...prev, effortValue: value },
        ),
      setAutoCompactWindow: window =>
        setAppState(prev =>
          prev.autoCompactWindow === window
            ? prev
            : { ...prev, autoCompactWindow: window },
        ),
      setBriefTranscript: brief =>
        setAppState(prev =>
          prev.briefTranscript === brief
            ? prev
            : { ...prev, briefTranscript: brief },
        ),
      setIsBriefOnly: briefOnly =>
        setAppState(prev =>
          prev.isBriefOnly === briefOnly
            ? prev
            : { ...prev, isBriefOnly: briefOnly },
        ),
      setExpandedView: view =>
        setAppState(prev =>
          prev.expandedView === view
            ? prev
            : { ...prev, expandedView: view },
        ),
      setPostTurnSummary: summary =>
        setAppState(prev =>
          prev.postTurnSummary === summary
            ? prev
            : { ...prev, postTurnSummary: summary },
        ),
      setStandaloneAgentContext: patch =>
        setAppState(prev => mergeStandaloneAgentContext(prev, patch)),
      setToolPermissionContext: update =>
        setAppState(prev => {
          const next =
            typeof update === 'function'
              ? update(prev.toolPermissionContext)
              : update
          return prev.toolPermissionContext === next
            ? prev
            : { ...prev, toolPermissionContext: next }
        }),
      taskRegistry: createTaskRegistry(getAppState, setAppState),
      sessionHooksRegistry: createSessionHooksRegistry(setAppState),
      setClassifierApprovals: createClassifierApprovalsSetter(setAppState),
      getReplContexts: () => getAppState().replContexts,
      setReplContext: createReplContextSetter(setAppState),
      setWebBrowserSlice: makeSetWebBrowserSlice(setAppState),
      abortSpeculation: () => abortSpeculation(setAppState),
      agentLifecycle: createAgentLifecycle(setAppState),
      teammateColors: createTeammateColors(getAppState, setAppState),
      abortController: this.abortController,
      readFileState: this.readFileState,
      nestedMemoryAttachmentTriggers: new Set<string>(),
      loadedNestedMemoryPaths: this.loadedNestedMemoryPaths,
      sessionEnvVars: this.sessionEnvVars,
      tmuxSocket: this.tmuxSocket,
      dynamicSkillDirTriggers: new Set<string>(),
      discoveredSkillNames: this.discoveredSkillNames,
      discoveredRemoteSkills: this.discoveredRemoteSkills,
      memorySelector: this.memorySelector,
      isolationLatch: this.isolationLatch,
      setInProgressToolUseIDs: () => {},
      addResponseLength: () => {},
      resetResponseLength: () => {},
      getFileHistoryState: processUserInputContext.getFileHistoryState,
      applyFileHistoryOp: processUserInputContext.applyFileHistoryOp,
      applyAttributionOp: processUserInputContext.applyAttributionOp,
      setSDKStatus,
    }

    headlessProfilerCheckpoint('before_skills_plugins')
    // Cache-only: headless/SDK/CCR startup must not block on network for
    // ref-tracked plugins. CCR populates the cache via CLAUDE_CODE_SYNC_PLUGIN_INSTALL
    // (headlessPluginInstall) or CLAUDE_CODE_PLUGIN_SEED_DIR before this runs;
    // SDK callers that need fresh source can call /reload-plugins.
    const [skills, { enabled: enabledPlugins, errors: pluginLoadErrors }] =
      await Promise.all([
        getSlashCommandToolSkills(getCwd()),
        loadAllPluginsCacheOnly(),
      ])
    headlessProfilerCheckpoint('after_skills_plugins')

    yield buildSystemInitMessage({
      tools,
      mcpClients,
      model: mainLoopModel,
      permissionMode: initialAppState.toolPermissionContext
        .mode as PermissionMode, // TODO: avoid the cast
      commands,
      agents,
      skills,
      plugins: enabledPlugins,
      pluginErrors: pluginLoadErrors.filter(isInitPluginError).map(e => ({
        plugin: e.source,
        type: e.type,
        message: getPluginErrorMessage(e),
      })),
      fastMode: initialAppState.fastMode,
    })

    // Record when system message is yielded for headless latency tracking
    headlessProfilerCheckpoint('system_message_yielded')

    if (!shouldQuery) {
      // Return the results of local slash commands.
      // Use messagesFromUserInput (not replayableMessages) for command output
      // because selectableUserMessagesFilter excludes local-command-stdout tags.
      for (const msg of messagesFromUserInput) {
        if (
          msg.type === 'user' &&
          typeof msg.message.content === 'string' &&
          (msg.message.content.includes(`<${LOCAL_COMMAND_STDOUT_TAG}>`) ||
            msg.message.content.includes(`<${LOCAL_COMMAND_STDERR_TAG}>`) ||
            msg.isCompactSummary)
        ) {
          yield {
            type: 'user',
            message: {
              ...msg.message,
              content: stripAnsi(msg.message.content),
            },
            session_id: getSessionId(),
            parent_tool_use_id: null,
            uuid: msg.uuid,
            timestamp: msg.timestamp,
            isReplay: !msg.isCompactSummary,
            isSynthetic: msg.isMeta || msg.isVisibleInTranscriptOnly,
          } as SDKUserMessageReplay
        }

        // Local command output — yield as a synthetic assistant message so
        // RC renders it as assistant-style text rather than a user bubble.
        // Emitted as assistant (not the dedicated SDKLocalCommandOutputMessage
        // system subtype) so mobile clients + session-ingress can parse it.
        if (
          msg.type === 'system' &&
          msg.subtype === 'local_command' &&
          typeof msg.content === 'string' &&
          (msg.content.includes(`<${LOCAL_COMMAND_STDOUT_TAG}>`) ||
            msg.content.includes(`<${LOCAL_COMMAND_STDERR_TAG}>`))
        ) {
          yield localCommandOutputToSDKAssistantMessage(msg.content, msg.uuid)
        }

        if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
          yield {
            type: 'system',
            subtype: 'compact_boundary' as const,
            session_id: getSessionId(),
            uuid: msg.uuid,
            compact_metadata: toSDKCompactMetadata(msg.compactMetadata),
          } as SDKCompactBoundaryMessage
        }
      }

      if (persistSession) {
        await recordNewMessages()
        if (
          isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
          isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
        ) {
          await flushSessionStorage()
        }
      }

      for (const msgToAck of options?.shouldQuery === false
        ? messagesToAck
        : []) {
        if (msgToAck.type === 'user') {
          const isPromptMessage =
            options?.uuid && msgToAck.uuid === options.uuid
          const fileAttachments = isPromptMessage
            ? options?.fileAttachments
            : undefined
          yield {
            type: 'user',
            message: msgToAck.message,
            session_id: getSessionId(),
            parent_tool_use_id: null,
            uuid: msgToAck.uuid,
            timestamp: msgToAck.timestamp,
            isReplay: true,
            ...(fileAttachments &&
              fileAttachments.length > 0 && {
                file_attachments: fileAttachments,
              }),
            ...(msgToAck.origin && { origin: msgToAck.origin }),
          } as SDKUserMessageReplay
        }
      }
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: Date.now() - startTime,
        duration_api_ms: getTotalAPIDuration(),
        num_turns: 0,
        result: resultText ?? '',
        stop_reason: null,
        session_id: getSessionId(),
        total_cost_usd: getTotalCost(),
        usage: this.totalUsage,
        modelUsage: getModelUsage(),
        permission_denials: this.permissionDenials,
        fast_mode_state: getFastModeState(
          mainLoopModel,
          initialAppState.fastMode,
        ),
        origin: options?.origin,
        uuid: randomUUID(),
      }
      return
    }

    if (fileHistoryEnabled() && persistSession) {
      messagesFromUserInput
        .filter(messageSelector().selectableUserMessagesFilter)
        .forEach(message => {
          void fileHistoryMakeSnapshot(
            processUserInputContext.getFileHistoryState,
            processUserInputContext.applyFileHistoryOp,
            message.uuid,
          )
        })
    }

    // Track current message usage (reset on each message_start)
    let currentMessageUsage: NonNullableUsage = EMPTY_USAGE
    let turnCount = 1
    let hasAcknowledgedInitialMessages = false
    // Track structured output from StructuredOutput tool calls
    let structuredOutputFromTool: unknown
    // Set when a PreToolUse hook defers a tool call during this turn
    let pendingDeferredToolUse:
      | { id: string; name: string; input: Record<string, unknown> }
      | undefined
    // Track the last stop_reason from assistant messages
    let lastStopReason: string | null = null
    // Reference-based watermark so error_during_execution's errors[] is
    // turn-scoped. A length-based index breaks when the 100-entry ring buffer
    // shift()s during the turn — the index slides. If this entry is rotated
    // out, lastIndexOf returns -1 and we include everything (safe fallback).
    const errorLogWatermark = getInMemoryErrors().at(-1)
    // Snapshot count before this query for delta-based retry limiting
    const initialStructuredOutputCalls = jsonSchema
      ? countToolCalls(this.mutableMessages, SYNTHETIC_OUTPUT_TOOL_NAME)
      : 0
    // query()'s return value: why the loop ended (reported as terminal_reason)
    const terminal: { value?: Terminal } = {}
    // Set when query signals max turns; the result is sent after the loop
    // finishes so terminal_reason is known.
    let maxTurnsReached: { turnCount: number; maxTurns: number } | undefined

    for await (const message of captureReturnValue(
      query({
        messages,
        systemPrompt,
        userContext,
        systemContext,
        canUseTool: wrappedCanUseTool,
        toolUseContext: processUserInputContext,
        fallbackModel,
        querySource: 'sdk',
        maxTurns,
        taskBudget,
        stopHookActive: options?.stopHookActive,
      }),
      terminal,
    )) {
      // Record assistant, user, and compact boundary messages
      if (
        message.type === 'assistant' ||
        message.type === 'user' ||
        (message.type === 'system' && message.subtype === 'compact_boundary')
      ) {
        if (message.type === 'assistant' && !firstAssistantMessageAt) {
          firstAssistantMessageAt = Date.now()
        }
        // Before writing a compact boundary, flush any in-memory-only
        // messages up through the preservedSegment tail. Attachments and
        // progress are now recorded inline (their switch cases below), but
        // this flush still matters for the preservedSegment tail walk.
        // If the SDK subprocess restarts before then (claude-desktop kills
        // between turns), tailUuid points to a never-written message →
        // applyPreservedSegmentRelinks fails its tail→head walk → returns
        // without pruning → resume loads full pre-compact history.
        if (
          persistSession &&
          message.type === 'system' &&
          message.subtype === 'compact_boundary'
        ) {
          const tailUuid = message.compactMetadata?.preservedSegment?.tailUuid
          if (tailUuid) {
            const tailIdx = this.mutableMessages.findLastIndex(
              m => m.uuid === tailUuid,
            )
            if (tailIdx !== -1) {
              await recordTranscript(this.mutableMessages.slice(0, tailIdx + 1))
              // Next incremental write starts over from the full array
              recordedCount = 0
              lastParentUuid = undefined
            }
          }
        }
        messages.push(message)
        if (persistSession) {
          // Fire-and-forget for assistant messages. claude.ts yields one
          // assistant message per content block, then mutates the last
          // one's message.usage/stop_reason on message_delta — relying on
          // the write queue's 100ms lazy jsonStringify. Awaiting here
          // blocks ask()'s generator, so message_delta can't run until
          // every block is consumed; the drain timer (started at block 1)
          // elapses first. Interactive CC doesn't hit this because
          // useLogMessages.ts fire-and-forgets. enqueueWrite is
          // order-preserving so fire-and-forget here is safe.
          if (message.type === 'assistant') {
            void recordNewMessages()
          } else {
            await recordNewMessages()
          }
        }

        // Acknowledge initial user messages after first transcript recording
        if (!hasAcknowledgedInitialMessages && messagesToAck.length > 0) {
          hasAcknowledgedInitialMessages = true
          for (const msgToAck of messagesToAck) {
            if (msgToAck.type === 'user') {
              // Echo the SDK file attachments back on the prompt they came with
              const isPromptMessage =
                options?.uuid && msgToAck.uuid === options.uuid
              const fileAttachments = isPromptMessage
                ? options?.fileAttachments
                : undefined
              yield {
                type: 'user',
                message: msgToAck.message,
                session_id: getSessionId(),
                parent_tool_use_id: null,
                uuid: msgToAck.uuid,
                timestamp: msgToAck.timestamp,
                isReplay: true,
                ...(fileAttachments &&
                  fileAttachments.length > 0 && {
                    file_attachments: fileAttachments,
                  }),
                ...(msgToAck.origin && { origin: msgToAck.origin }),
              } as SDKUserMessageReplay
            }
          }
        }
      }

      if (message.type === 'user') {
        turnCount++
      }

      switch (message.type) {
        case 'sdk_status':
          yield {
            type: 'system' as const,
            subtype: 'status' as const,
            status: message.status,
            ...(message.metadata?.compactResult !== undefined && {
              compact_result: message.metadata.compactResult,
            }),
            ...(message.metadata?.compactError !== undefined && {
              compact_error: message.metadata.compactError,
            }),
            session_id: getSessionId(),
            uuid: randomUUID(),
          }
          continue
        // Only the interactive UI shows these
        case 'compact_progress':
        case 'stream_mode':
        case 'response_length':
          continue
        case 'tombstone': {
          // Tombstone messages are control signals for removing messages
          const idx = messages.findLastIndex(
            m => m.uuid === message.message.uuid,
          )
          if (idx !== -1) {
            messages.splice(idx, 1)
            if (recordedCount > idx) recordedCount--
            if (cursorScanStart > idx) cursorScanStart--
          }
          const mutableIdx = this.mutableMessages.findLastIndex(
            m => m.uuid === message.message.uuid,
          )
          if (mutableIdx !== -1) this.mutableMessages.splice(mutableIdx, 1)
          break
        }
        case 'assistant':
          // Capture stop_reason if already set (synthetic messages). For
          // streamed responses, this is null at content_block_stop time;
          // the real value arrives via message_delta (handled below).
          if (message.message.stop_reason != null) {
            lastStopReason = message.message.stop_reason
          }
          this.mutableMessages.push(message)
          yield* normalizeMessage(message)
          break
        case 'progress':
          this.mutableMessages.push(message)
          // Record inline so the dedup loop in the next ask() call sees it
          // as already-recorded. Without this, deferred progress interleaves
          // with already-recorded tool_results in mutableMessages, and the
          // dedup walk freezes startingParentUuid at the wrong message —
          // forking the chain and orphaning the conversation on resume.
          if (persistSession) {
            messages.push(message)
            void recordNewMessages()
          }
          yield* normalizeMessage(message)
          break
        case 'user':
          this.mutableMessages.push(message)
          yield* normalizeMessage(message)
          break
        case 'stream_event':
          if (message.event.type === 'message_start') {
            // Reset current message usage for new message
            currentMessageUsage = EMPTY_USAGE
            currentMessageUsage = updateUsage(
              currentMessageUsage,
              message.event.message.usage,
            )
          }
          if (message.event.type === 'message_delta') {
            currentMessageUsage = updateUsage(
              currentMessageUsage,
              message.event.usage,
            )
            // Capture stop_reason from message_delta. The assistant message
            // is yielded at content_block_stop with stop_reason=null; the
            // real value only arrives here (see claude.ts message_delta
            // handler). Without this, result.stop_reason is always null.
            if (message.event.delta.stop_reason != null) {
              lastStopReason = message.event.delta.stop_reason
            }
            if (persistSession) void recordNewMessages()
          }
          if (message.event.type === 'message_stop') {
            // Accumulate current message usage into total
            this.totalUsage = accumulateUsage(
              this.totalUsage,
              currentMessageUsage,
            )
          }

          if (includePartialMessages) {
            yield {
              type: 'stream_event' as const,
              event: message.event,
              session_id: getSessionId(),
              parent_tool_use_id: null,
              uuid: randomUUID(),
              ...(message.ttftMs !== undefined && { ttft_ms: message.ttftMs }),
            }
          }

          break
        case 'attachment':
          this.mutableMessages.push(message)
          // Record inline (same reason as progress above).
          if (persistSession) {
            messages.push(message)
            void recordNewMessages()
          }

          // Surface recalled memories to SDK consumers
          if (message.attachment.type === 'relevant_memories') {
            const recall = buildMemoryRecallMessage(
              message.attachment.memories as ReadonlyArray<{
                path: string
                content: string
              }>,
            )
            if (recall) {
              yield recall
            }
          }
          // Extract structured output from StructuredOutput tool calls
          else if (message.attachment.type === 'structured_output') {
            structuredOutputFromTool = message.attachment.data
          }
          // A PreToolUse hook deferred a tool call; query.ts ends the turn
          else if (message.attachment.type === 'hook_deferred_tool') {
            pendingDeferredToolUse = {
              id: message.attachment.toolUseID,
              name: message.attachment.toolName,
              input: message.attachment.toolInput,
            }
          }
          // Handle max turns reached signal from query.ts
          else if (message.attachment.type === 'max_turns_reached') {
            maxTurnsReached = {
              turnCount: message.attachment.turnCount as number,
              maxTurns: message.attachment.maxTurns as number,
            }
            continue
          }
          // Yield queued_command attachments as SDK user message replays
          else if (
            replayUserMessages &&
            message.attachment.type === 'queued_command'
          ) {
            const queued = message.attachment
            yield {
              type: 'user',
              message: {
                role: 'user' as const,
                content: queued.prompt,
              },
              session_id: getSessionId(),
              parent_tool_use_id: null,
              uuid: queued.source_uuid || message.uuid,
              timestamp: message.timestamp,
              isReplay: true,
              ...(queued.fileAttachments?.length && {
                file_attachments: queued.fileAttachments,
              }),
              ...(queued.origin && { origin: queued.origin }),
            } as SDKUserMessageReplay
          }
          break
        case 'stream_request_start':
          if (includePartialMessages) {
            yield {
              type: 'system' as const,
              subtype: 'status' as const,
              status: 'requesting' as const,
              uuid: randomUUID(),
              session_id: getSessionId(),
            }
          }
          break
        case 'notification': {
          // Only text notifications travel as events
          const notification = message.notification as Extract<
            typeof message.notification,
            { text: string }
          >
          yield {
            type: 'system' as const,
            subtype: 'notification' as const,
            key: notification.key,
            text: notification.text,
            priority: notification.priority,
            ...(notification.color !== undefined && {
              color: notification.color,
            }),
            ...(notification.timeoutMs !== undefined && {
              timeout_ms: notification.timeoutMs,
            }),
            uuid: randomUUID(),
            session_id: getSessionId(),
          }
          break
        }
        case 'system': {
          // Snip boundary: replay on our store to remove zombie messages and
          // stale markers. The yielded boundary is a signal, not data to push —
          // the replay produces its own equivalent boundary. Without this,
          // markers persist and re-trigger on every turn, and mutableMessages
          // never shrinks (memory leak in long SDK sessions). The subtype
          // check lives inside the injected callback so feature-gated strings
          // stay out of this file (excluded-strings check).
          if (feature('HISTORY_SNIP')) {
            const snipResult = this.config.snipReplay?.(
              message,
              this.mutableMessages,
            )
            if (snipResult !== undefined) {
              if (snipResult.executed) {
                this.mutableMessages.length = 0
                this.mutableMessages.push(...snipResult.messages)
              }
              break
            }
          }
          this.mutableMessages.push(message)
          // Yield compact boundary messages to SDK
          if (
            message.subtype === 'compact_boundary' &&
            message.compactMetadata
          ) {
            // Release pre-compaction messages for GC. The boundary was just
            // pushed so it's the last element. query.ts already uses
            // getMessagesAfterCompactBoundary() internally, so only
            // post-boundary messages are needed going forward.
            const mutableBoundaryIdx = this.mutableMessages.length - 1
            if (mutableBoundaryIdx > 0) {
              this.mutableMessages.splice(0, mutableBoundaryIdx)
            }
            const localBoundaryIdx = messages.length - 1
            if (localBoundaryIdx > 0) {
              messages.splice(0, localBoundaryIdx)
              recordedCount = messages.length
              cursorScanStart = messages.length
            }

            yield {
              type: 'system',
              subtype: 'compact_boundary' as const,
              session_id: getSessionId(),
              uuid: message.uuid,
              compact_metadata: toSDKCompactMetadata(message.compactMetadata),
            }
          }
          if (message.subtype === 'api_error') {
            yield {
              type: 'system',
              subtype: 'api_retry' as const,
              attempt: message.retryAttempt,
              max_retries: message.maxRetries,
              retry_delay_ms: message.retryInMs,
              error_status: message.error.status ?? null,
              error: categorizeRetryableAPIError(message.error),
              session_id: getSessionId(),
              uuid: message.uuid,
            }
          }
          // Don't yield other system messages in headless mode
          break
        }
        case 'tool_use_summary':
          // Yield tool use summary messages to SDK
          yield {
            type: 'tool_use_summary' as const,
            summary: message.summary,
            preceding_tool_use_ids: message.precedingToolUseIds,
            session_id: getSessionId(),
            uuid: message.uuid,
          }
          break
      }

      // Check if USD budget has been exceeded
      if (maxBudgetUsd !== undefined && getTotalCost() >= maxBudgetUsd) {
        if (persistSession) {
          await recordNewMessages(true)
          if (
            isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
            isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
          ) {
            await flushSessionStorage()
          }
        }
        yield {
          type: 'result',
          subtype: 'error_max_budget_usd',
          duration_ms: Date.now() - startTime,
          duration_api_ms: getTotalAPIDuration(),
          is_error: true,
          num_turns: turnCount,
          stop_reason: lastStopReason,
          session_id: getSessionId(),
          total_cost_usd: getTotalCost(),
          usage: this.totalUsage,
          modelUsage: getModelUsage(),
          permission_denials: this.permissionDenials,
          fast_mode_state: getFastModeState(
            mainLoopModel,
            initialAppState.fastMode,
          ),
          origin: options?.origin,
          uuid: randomUUID(),
          errors: [`Reached maximum budget ($${maxBudgetUsd})`],
        }
        return
      }

      // Check if structured output retry limit exceeded (only on user messages)
      if (message.type === 'user' && jsonSchema) {
        const currentCalls = countToolCalls(
          this.mutableMessages,
          SYNTHETIC_OUTPUT_TOOL_NAME,
        )
        const callsThisQuery = currentCalls - initialStructuredOutputCalls
        const maxRetries = parseInt(
          process.env.MAX_STRUCTURED_OUTPUT_RETRIES || '5',
          10,
        )
        // Already holding structured output from this turn: not a retry overrun
        if (
          callsThisQuery >= maxRetries &&
          structuredOutputFromTool === undefined
        ) {
          if (persistSession) {
            await recordNewMessages(true)
            if (
              isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
              isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
            ) {
              await flushSessionStorage()
            }
          }
          yield {
            type: 'result',
            subtype: 'error_max_structured_output_retries',
            duration_ms: Date.now() - startTime,
            duration_api_ms: getTotalAPIDuration(),
            is_error: true,
            num_turns: turnCount,
            stop_reason: lastStopReason,
            session_id: getSessionId(),
            total_cost_usd: getTotalCost(),
            usage: this.totalUsage,
            modelUsage: getModelUsage(),
            permission_denials: this.permissionDenials,
            fast_mode_state: getFastModeState(
              mainLoopModel,
              initialAppState.fastMode,
            ),
            origin: options?.origin,
            uuid: randomUUID(),
            errors: [
              `Failed to provide valid structured output after ${maxRetries} attempts`,
            ],
          }
          return
        }
      }
    }

    // Stop hooks yield progress/attachment messages AFTER the assistant
    // response (via yield* handleStopHooks in query.ts). Since #23537 pushes
    // those to `messages` inline, last(messages) can be a progress/attachment
    // instead of the assistant — which makes textResult extraction below
    // return '' and -p mode emit a blank line. Allowlist to assistant|user:
    // isResultSuccessful handles both (user with all tool_result blocks is a
    // valid successful terminal state).
    const result = messages.findLast(
      m => m.type === 'assistant' || m.type === 'user',
    )
    // Capture for the error_during_execution diagnostic — isResultSuccessful
    // is a type predicate (message is Message), so inside the false branch
    // `result` narrows to never and these accesses don't typecheck.
    const edeResultType = result?.type ?? 'undefined'
    const edeLastContentType =
      result?.type === 'assistant'
        ? (last(result.message.content)?.type ?? 'none')
        : 'n/a'

    // Flush buffered transcript writes before yielding result.
    // The desktop app kills the CLI process immediately after receiving the
    // result message, so any unflushed writes would be lost.
    if (persistSession) {
      await recordNewMessages(true)
      if (
        isEnvTruthy(process.env.CLAUDE_CODE_EAGER_FLUSH) ||
        isEnvTruthy(process.env.CLAUDE_CODE_IS_COWORK)
      ) {
        await flushSessionStorage()
      }
    }

    // The turn stopped at a deferred tool call: report it so the caller can
    // resume later with `-p --resume`.
    if (pendingDeferredToolUse) {
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: Date.now() - startTime,
        duration_api_ms: getTotalAPIDuration(),
        num_turns: turnCount,
        result: '',
        stop_reason: 'tool_deferred',
        session_id: getSessionId(),
        total_cost_usd: getTotalCost(),
        usage: this.totalUsage,
        modelUsage: getModelUsage(),
        permission_denials: this.permissionDenials,
        deferred_tool_use: pendingDeferredToolUse,
        terminal_reason: terminal.value?.reason,
        fast_mode_state: getFastModeState(
          mainLoopModel,
          initialAppState.fastMode,
        ),
        origin: options?.origin,
        uuid: randomUUID(),
      }
      return
    }

    if (maxTurnsReached) {
      yield {
        type: 'result',
        subtype: 'error_max_turns',
        duration_ms: Date.now() - startTime,
        duration_api_ms: getTotalAPIDuration(),
        is_error: true,
        num_turns: maxTurnsReached.turnCount,
        stop_reason: lastStopReason,
        session_id: getSessionId(),
        total_cost_usd: getTotalCost(),
        usage: this.totalUsage,
        modelUsage: getModelUsage(),
        permission_denials: this.permissionDenials,
        terminal_reason: terminal.value?.reason,
        fast_mode_state: getFastModeState(
          mainLoopModel,
          initialAppState.fastMode,
        ),
        origin: options?.origin,
        uuid: randomUUID(),
        errors: [
          `Reached maximum number of turns (${maxTurnsReached.maxTurns})`,
        ],
      }
      return
    }

    if (!isResultSuccessful(result, lastStopReason)) {
      yield {
        type: 'result',
        subtype: 'error_during_execution',
        duration_ms: Date.now() - startTime,
        duration_api_ms: getTotalAPIDuration(),
        is_error: true,
        num_turns: turnCount,
        stop_reason: lastStopReason,
        session_id: getSessionId(),
        total_cost_usd: getTotalCost(),
        usage: this.totalUsage,
        modelUsage: getModelUsage(),
        permission_denials: this.permissionDenials,
        terminal_reason: terminal.value?.reason,
        fast_mode_state: getFastModeState(
          mainLoopModel,
          initialAppState.fastMode,
        ),
        origin: options?.origin,
        uuid: randomUUID(),
        // Diagnostic prefix: these are what isResultSuccessful() checks — if
        // the result type isn't assistant-with-text/thinking or user-with-
        // tool_result, and stop_reason isn't end_turn, that's why this fired.
        // errors[] is turn-scoped via the watermark; previously it dumped the
        // entire process's logError buffer (ripgrep timeouts, ENOENT, etc).
        errors: (() => {
          const all = getInMemoryErrors()
          const start = errorLogWatermark
            ? all.lastIndexOf(errorLogWatermark) + 1
            : 0
          return [
            `[ede_diagnostic] result_type=${edeResultType} last_content_type=${edeLastContentType} stop_reason=${lastStopReason}`,
            ...all.slice(start).map(_ => _.error),
          ]
        })(),
      }
      return
    }

    // Extract the text result based on message type
    let textResult = ''
    let isApiError = false
    let apiErrorStatus: number | null = null

    if (result.type === 'assistant') {
      const lastContent = last(result.message.content)
      if (
        lastContent?.type === 'text' &&
        !SYNTHETIC_MESSAGES.has(lastContent.text)
      ) {
        textResult = lastContent.text
      }
      isApiError = Boolean(result.isApiErrorMessage)
      apiErrorStatus = result.apiErrorStatus ?? null
    }

    if (!isApiError && firstAssistantMessageAt) {
      logEvent('tengu_sdk_ttft', {
        ttft_ms: firstAssistantMessageAt - startTime,
        model: String(
          mainLoopModel,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }

    yield {
      type: 'result',
      subtype: 'success',
      is_error: isApiError,
      api_error_status: apiErrorStatus,
      duration_ms: Date.now() - startTime,
      duration_api_ms: getTotalAPIDuration(),
      num_turns: turnCount,
      result: textResult,
      stop_reason: lastStopReason,
      session_id: getSessionId(),
      total_cost_usd: getTotalCost(),
      usage: this.totalUsage,
      modelUsage: getModelUsage(),
      permission_denials: this.permissionDenials,
      structured_output: structuredOutputFromTool,
      terminal_reason: terminal.value?.reason,
      fast_mode_state: getFastModeState(
        mainLoopModel,
        initialAppState.fastMode,
      ),
      origin: options?.origin,
      uuid: randomUUID(),
    }
  }

  interrupt(): void {
    this.abortController.abort()
  }

  getMessages(): readonly Message[] {
    return this.mutableMessages
  }

  getReadFileState(): FileStateCache {
    return this.readFileState
  }

  getSessionId(): string {
    return getSessionId()
  }

  setModel(model: string): void {
    this.config.userSpecifiedModel = model
  }

  /**
   * Empty what the engine has collected, including the file state cache and
   * session env vars it was given, and drop its memory attributors.
   */
  dispose(): void {
    this.mutableMessages.length = 0
    this.permissionDenials.length = 0
    this.readFileState.clear()
    this.discoveredSkillNames.clear()
    this.discoveredRemoteSkills.clear()
    this.loadedNestedMemoryPaths.clear()
    this.sessionEnvVars.clear()
    unregisterMemoryAttribution('messages', this.messagesAttributor)
    unregisterMemoryAttribution(
      'file_state_cache',
      this.fileStateAttributor,
    )
  }
}

/**
 * Sends a single prompt to the Claude API and returns the response.
 * Assumes that claude is being used non-interactively -- will not
 * ask the user for permissions or further input.
 *
 * Convenience wrapper around QueryEngine for one-shot usage.
 */
export async function* ask({
  commands,
  prompt,
  promptUuid,
  isMeta,
  shouldQuery,
  stopHookActive,
  fileAttachments,
  origin,
  clientPlatform,
  cwd,
  tools,
  refreshTools,
  refreshMcpClients,
  mcpClients,
  verbose = false,
  thinkingConfig,
  maxTurns,
  maxBudgetUsd,
  taskBudget,
  canUseTool,
  mutableMessages = [],
  getReadFileCache,
  setReadFileCache,
  sessionEnvVars,
  tmuxSocket,
  isolationLatch,
  customSystemPrompt,
  appendSystemPrompt,
  planModeInstructions,
  appendSubagentSystemPrompt,
  excludeDynamicSections,
  userSpecifiedModel,
  fallbackModel,
  jsonSchema,
  getAppState,
  setAppState,
  abortController,
  replayUserMessages = false,
  includePartialMessages = false,
  forwardSubagentText = false,
  handleElicitation,
  onCommandLifecycle,
  sessionState,
  agents = [],
  allowedAgentTypes,
  setSDKStatus,
  orphanedPermission,
  deferredToolUse,
}: {
  commands: Command[]
  prompt: string | Array<ContentBlockParam>
  promptUuid?: string
  isMeta?: boolean
  shouldQuery?: boolean
  stopHookActive?: boolean
  fileAttachments?: InboundAttachment[]
  origin?: MessageOrigin
  clientPlatform?: string
  cwd: string
  tools: Tools
  refreshTools?: () => Tools
  refreshMcpClients?: () => MCPServerConnection[]
  verbose?: boolean
  mcpClients: MCPServerConnection[]
  thinkingConfig?: ThinkingConfig
  maxTurns?: number
  maxBudgetUsd?: number
  taskBudget?: { total: number }
  canUseTool: CanUseToolFn
  mutableMessages?: Message[]
  customSystemPrompt?: string | string[]
  appendSystemPrompt?: string
  planModeInstructions?: string
  appendSubagentSystemPrompt?: string
  excludeDynamicSections?: boolean
  userSpecifiedModel?: string
  fallbackModel?: string
  jsonSchema?: Record<string, unknown>
  getAppState: () => AppState
  setAppState: (f: (prev: AppState) => AppState) => void
  getReadFileCache: () => FileStateCache
  setReadFileCache: (cache: FileStateCache) => void
  sessionEnvVars?: Map<string, string>
  tmuxSocket?: TmuxSocket
  isolationLatch?: IsolationLatch
  abortController?: AbortController
  replayUserMessages?: boolean
  includePartialMessages?: boolean
  forwardSubagentText?: boolean
  handleElicitation?: ToolUseContext['handleElicitation']
  onCommandLifecycle?: ToolUseContext['onCommandLifecycle']
  sessionState?: SessionState
  agents?: AgentDefinition[]
  allowedAgentTypes?: string[]
  setSDKStatus?: ToolUseContext['setSDKStatus']
  orphanedPermission?: OrphanedPermission
  deferredToolUse?: HookDeferredToolAttachment
}): AsyncGenerator<SDKMessage, void, unknown> {
  const engine = new QueryEngine({
    cwd,
    tools,
    refreshTools,
    refreshMcpClients,
    commands,
    mcpClients,
    agents,
    allowedAgentTypes,
    canUseTool,
    getAppState,
    setAppState,
    initialMessages: mutableMessages,
    readFileCache: cloneFileStateCache(getReadFileCache()),
    sessionEnvVars,
    tmuxSocket,
    isolationLatch,
    customSystemPrompt,
    appendSystemPrompt,
    planModeInstructions,
    appendSubagentSystemPrompt,
    excludeDynamicSections,
    userSpecifiedModel,
    fallbackModel,
    thinkingConfig,
    maxTurns,
    maxBudgetUsd,
    taskBudget,
    jsonSchema,
    verbose,
    handleElicitation,
    onCommandLifecycle,
    sessionState,
    replayUserMessages,
    includePartialMessages,
    forwardSubagentText,
    setSDKStatus,
    abortController,
    orphanedPermission,
    deferredToolUse,
    ...(feature('HISTORY_SNIP')
      ? {
          snipReplay: (yielded: Message, store: Message[]) => {
            if (!snipProjection!.isSnipBoundaryMessage(yielded))
              return undefined
            return snipModule!.snipCompactIfNeeded(store, { force: true })
          },
        }
      : {}),
  })

  try {
    yield* engine.submitMessage(prompt, {
      uuid: promptUuid,
      isMeta,
      shouldQuery,
      stopHookActive,
      fileAttachments,
      origin,
      clientPlatform,
    })
  } finally {
    setReadFileCache(engine.getReadFileState())
  }
}

/** Re-yield `gen` and keep its return value in `ref.value`. */
async function* captureReturnValue<T, R>(
  gen: AsyncGenerator<T, R>,
  ref: { value?: R },
): AsyncGenerator<T, void> {
  ref.value = yield* gen
}
