/**
 * Shared helpers for building the API cache-key prefix (systemPrompt,
 * userContext, systemContext) for query() calls.
 *
 * Lives in its own file because it imports from context.ts and
 * constants/prompts.ts, which are high in the dependency graph. Putting
 * these imports in systemPrompt.ts or sideQuestion.ts (both reachable
 * from commands.ts) would create cycles. Only entrypoint-layer files
 * import from here (QueryEngine.ts, cli/print.ts).
 */

import type { Command } from '../commands.js'
import {
  getExcludedDynamicSectionsContent,
  getSystemPrompt,
} from '../constants/prompts.js'
import { getSystemContext, getUserContext } from '../context.js'
import { abortSpeculation } from '../services/PromptSuggestion/speculation.js'
import type { MCPServerConnection } from '../services/mcp/types.js'
import type { AppState } from '../state/AppStateStore.js'
import { createReplContextSetter } from '../state/replContexts.js'
import { makeSetWebBrowserSlice } from '../state/webBrowserState.js'
import type { Tools, ToolUseContext } from '../Tool.js'
import type { AgentDefinition } from '../tools/AgentTool/loadAgentsDir.js'
import type { Message } from '../types/message.js'
import { createAbortController } from './abortController.js'
import { createAgentLifecycle } from './agentLifecycle.js'
import { createClassifierApprovalsSetter } from './classifierApprovals.js'
import type { FileStateCache } from './fileStateCache.js'
import type { CacheSafeParams } from './forkedAgent.js'
import { createSessionHooksRegistry } from './hooks/sessionHooks.js'
import { getMainLoopModel, getRuntimeMainLoopModel } from './model/model.js'
import { mergeStandaloneAgentContext } from './standaloneAgent.js'
import { createTeammateColors } from './swarm/teammateColors.js'
import { asSystemPrompt } from './systemPromptType.js'
import { createTaskRegistry } from './task/framework.js'
import {
  shouldEnableThinkingByDefault,
  type ThinkingConfig,
} from './thinking.js'

/**
 * Fetch the three context pieces that form the API cache-key prefix:
 * systemPrompt parts, userContext, systemContext.
 *
 * When customSystemPrompt is set, the default getSystemPrompt build and
 * getSystemContext are skipped — the custom prompt replaces the default
 * entirely, and systemContext would be appended to a default that isn't
 * being used.
 *
 * Callers assemble the final systemPrompt from defaultSystemPrompt (or
 * customSystemPrompt) + optional extras + appendSystemPrompt. QueryEngine
 * injects coordinator userContext and memory-mechanics prompt on top;
 * sideQuestion's fallback uses the base result directly.
 *
 * With excludeDynamicSections, the per-user dynamic sections left out of the
 * system prompt — and systemContext — go into userContext instead.
 */
export async function fetchSystemPromptParts({
  tools,
  mainLoopModel,
  additionalWorkingDirectories,
  customSystemPrompt,
  excludeDynamicSections,
  cacheBreakerPhrase,
}: {
  tools: Tools
  mainLoopModel: string
  additionalWorkingDirectories: string[]
  customSystemPrompt: string | string[] | undefined
  excludeDynamicSections?: boolean
  cacheBreakerPhrase?: string
}): Promise<{
  defaultSystemPrompt: string[]
  userContext: { [k: string]: string }
  systemContext: { [k: string]: string }
}> {
  const [defaultSystemPrompt, userContext, systemContext, excludedSections] =
    await Promise.all([
      customSystemPrompt !== undefined
        ? Promise.resolve([])
        : getSystemPrompt(tools, mainLoopModel, additionalWorkingDirectories, {
            excludeDynamicSections,
          }),
      getUserContext(),
      customSystemPrompt !== undefined
        ? Promise.resolve({})
        : getSystemContext(cacheBreakerPhrase),
      excludeDynamicSections && customSystemPrompt === undefined
        ? getExcludedDynamicSectionsContent(
            mainLoopModel,
            additionalWorkingDirectories,
          )
        : Promise.resolve({}),
    ])
  if (excludeDynamicSections) {
    return {
      defaultSystemPrompt,
      userContext: { ...systemContext, ...userContext, ...excludedSections },
      systemContext: {},
    }
  }
  return { defaultSystemPrompt, userContext, systemContext }
}

/**
 * Build CacheSafeParams from raw inputs when getLastCacheSafeParams() is null.
 *
 * Used by the SDK side_question handler (print.ts) on resume before a turn
 * completes — there's no stopHooks snapshot yet. Mirrors the system prompt
 * assembly in QueryEngine.ts:ask() so the rebuilt prefix matches what the
 * main loop will send, preserving the cache hit in the common case.
 *
 * May still miss the cache if the main loop applies extras this path doesn't
 * know about (coordinator mode, memory-mechanics prompt). That's acceptable —
 * the alternative is returning null and failing the side question entirely.
 */
export async function buildSideQuestionFallbackParams({
  tools,
  commands,
  mcpClients,
  messages,
  readFileState,
  getAppState,
  setAppState,
  customSystemPrompt,
  appendSystemPrompt,
  excludeDynamicSections,
  thinkingConfig,
  agents,
}: {
  tools: Tools
  commands: Command[]
  mcpClients: MCPServerConnection[]
  messages: Message[]
  readFileState: FileStateCache
  getAppState: () => AppState
  setAppState: (f: (prev: AppState) => AppState) => void
  customSystemPrompt: string | string[] | undefined
  appendSystemPrompt: string | undefined
  excludeDynamicSections?: boolean
  thinkingConfig: ThinkingConfig | undefined
  agents: AgentDefinition[]
}): Promise<CacheSafeParams> {
  const appState = getAppState()
  const mainLoopModel = getRuntimeMainLoopModel({
    permissionMode: appState.toolPermissionContext.mode,
    mainLoopModel: getMainLoopModel(),
  })

  const { defaultSystemPrompt, userContext, systemContext } =
    await fetchSystemPromptParts({
      tools,
      mainLoopModel,
      additionalWorkingDirectories: Array.from(
        appState.toolPermissionContext.additionalWorkingDirectories.keys(),
      ),
      customSystemPrompt,
      excludeDynamicSections,
      cacheBreakerPhrase: appState.cacheBreakerPhrase,
    })

  const systemPrompt = asSystemPrompt([
    ...(typeof customSystemPrompt === 'string'
      ? [customSystemPrompt]
      : Array.isArray(customSystemPrompt)
        ? customSystemPrompt
        : defaultSystemPrompt),
    ...(appendSystemPrompt ? [appendSystemPrompt] : []),
  ])

  // Strip in-progress assistant message (stop_reason === null) — same guard
  // as btw.tsx. The SDK can fire side_question mid-turn.
  const last = messages.at(-1)
  const forkContextMessages =
    last?.type === 'assistant' && last.message.stop_reason === null
      ? messages.slice(0, -1)
      : messages

  const toolUseContext: ToolUseContext = {
    options: {
      commands,
      debug: false,
      mainLoopModel,
      tools,
      verbose: false,
      thinkingConfig:
        thinkingConfig ??
        (shouldEnableThinkingByDefault() !== false
          ? { type: 'adaptive' }
          : { type: 'disabled' }),
      mcpClients,
      mcpResources: {},
      isNonInteractiveSession: true,
      agentDefinitions: { activeAgents: agents, allAgents: [] },
      customSystemPrompt,
      appendSystemPrompt,
    },
    abortController: createAbortController(),
    readFileState,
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
    messages: forkContextMessages,
    turnStartIndex: 0,
    setInProgressToolUseIDs: () => {},
    addResponseLength: () => {},
    resetResponseLength: () => {},
    getFileHistoryState: () => undefined,
    applyFileHistoryOp: () => {},
    applyAttributionOp: () => {},
  }

  return {
    systemPrompt,
    userContext,
    systemContext,
    toolUseContext,
    forkContextMessages,
  }
}
