import { getSystemPrompt } from '../../constants/prompts.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import { registerAsyncAgent } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import type { ToolUseContext } from '../../Tool.js'
import { asAgentId } from '../../types/ids.js'
import type { Message } from '../../types/message.js'
import {
  getAgentContext,
  runWithAgentContext,
} from '../../utils/agentContext.js'
import { getPermissionContext } from '../../utils/contextLayers.js'
import { createUserMessage } from '../../utils/messages.js'
import { getAgentModel } from '../../utils/model/agent.js'
import { getQuerySourceForAgent } from '../../utils/promptCategory.js'
import { buildEffectiveSystemPrompt } from '../../utils/systemPrompt.js'
import type { SystemPrompt } from '../../utils/systemPromptType.js'
import { getParentSessionId } from '../../utils/teammate.js'
import { createAgentId } from '../../utils/uuid.js'
import { REPL_MAIN_CONTEXT_ID } from '../REPLTool/constants.js'
import { extractReplBlocks } from '../REPLTool/replay.js'
import type { ReplHydration } from '../REPLTool/types.js'
import { runAsyncAgentLifecycle } from './agentToolUtils.js'
import { buildChildMessage, FORK_AGENT } from './forkSubagent.js'
import { runAgent } from './runAgent.js'

/**
 * Start a background fork of the current conversation with `directive` as its
 * task. The child reuses the parent's system prompt, tool pool and history;
 * `precedingMessages` come before the directive. Returns null when the
 * parent's system prompt cannot be produced.
 */
export async function spawnForkFromDirective(
  directive: string,
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  precedingMessages?: Message[],
): Promise<{ agentId: string; name: string } | null> {
  let systemPrompt = toolUseContext.renderedSystemPrompt
  if (!systemPrompt) {
    systemPrompt = await buildForkSystemPrompt(toolUseContext)
    if (!systemPrompt) {
      logFeatureBad('subagent_launch', 'subagent_fork_prompt_missing')
      return null
    }
  }

  const replHydration: ReplHydration = {
    kind: 'fork',
    log: (() => {
      const contextId = toolUseContext.agentId ?? REPL_MAIN_CONTEXT_ID
      const replayLog =
        toolUseContext.getReplContexts()[contextId]?.replayLog
      if (replayLog) return [...replayLog]
      if (toolUseContext.replHydration?.kind === 'resume') {
        return extractReplBlocks(toolUseContext.messages)
      }
      return []
    })(),
  }
  const name = deriveForkName(directive)
  const description =
    directive.length > 50 ? directive.slice(0, 49) + '…' : directive
  const agentId = createAgentId(name)
  const { taskRegistry } = toolUseContext
  const startTime = Date.now()
  const task = registerAsyncAgent({
    agentId,
    description,
    prompt: directive,
    selectedAgent: FORK_AGENT,
    taskRegistry,
    toolUseId: toolUseContext.toolUseId,
  })
  const abortController = task.abortController!

  toolUseContext.agentLifecycle.registerName(name, asAgentId(agentId))

  const metadata = {
    prompt: directive,
    resolvedAgentModel: getAgentModel(
      FORK_AGENT.model,
      toolUseContext.options.mainLoopModel,
      undefined,
      getPermissionContext(toolUseContext).mode,
    ),
    isBuiltInAgent: true,
    startTime,
    agentType: FORK_AGENT.agentType,
    isAsync: true,
    source: FORK_AGENT.source,
  }

  void runWithAgentContext(
    {
      agentId,
      parentAgentId: getAgentContext()?.agentId,
      parentSessionId: getParentSessionId(),
      agentType: 'subagent',
      subagentName: FORK_AGENT.agentType,
      isBuiltIn: true,
      invocationKind: 'spawn',
      invocationEmitted: false,
    },
    () =>
      runAsyncAgentLifecycle({
        taskId: task.agentId,
        abortController,
        makeStream: (onCacheSafeParams, onQueryProgress) =>
          runAgent({
            onQueryProgress,
            agentDefinition: FORK_AGENT,
            promptMessages: [
              ...(precedingMessages ?? []),
              createUserMessage({
                content: [
                  { type: 'text', text: buildChildMessage(directive) },
                ],
              }),
            ],
            toolUseContext,
            canUseTool,
            isAsync: true,
            querySource: getQuerySourceForAgent(FORK_AGENT.agentType, true),
            spawnedBySkill:
              toolUseContext.options.spawnedBySkill ??
              toolUseContext.options.activeSkill,
            model: undefined,
            override: {
              systemPrompt,
              agentId: asAgentId(task.agentId),
              abortController,
              replHydration,
            },
            availableTools: toolUseContext.options.tools,
            forkContextMessages: toolUseContext.messages,
            useExactTools: true,
            onCacheSafeParams,
            description,
            name,
          }),
        metadata,
        description,
        toolUseContext,
        taskRegistry,
        agentIdForCleanup: agentId,
        enableSummarization: true,
        getWorktreeResult: async () => ({}),
      }),
  )
  logFeatureOk('subagent_launch')
  return { agentId, name }
}

/** Rebuild the main thread's system prompt when no rendered copy is threaded. */
async function buildForkSystemPrompt(
  toolUseContext: ToolUseContext,
): Promise<SystemPrompt> {
  const appState = toolUseContext.getAppState()
  const mainThreadAgentDefinition = appState.agent
    ? appState.agentDefinitions.activeAgents.find(
        a => a.agentType === appState.agent,
      )
    : undefined
  const additionalWorkingDirectories = Array.from(
    getPermissionContext(
      toolUseContext,
    ).additionalWorkingDirectories.keys(),
  )
  const defaultSystemPrompt = await getSystemPrompt(
    toolUseContext.options.tools,
    toolUseContext.options.mainLoopModel,
    additionalWorkingDirectories,
  )
  return buildEffectiveSystemPrompt({
    mainThreadAgentDefinition,
    toolUseContext,
    customSystemPrompt: toolUseContext.options.customSystemPrompt,
    defaultSystemPrompt,
    appendSystemPrompt: toolUseContext.options.appendSystemPrompt,
  })
}

/** Agent name from the directive's first three words. */
export function deriveForkName(directive: string): string {
  return (
    directive
      .trim()
      .split(/\s+/)
      .slice(0, 3)
      .join('-')
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 24) || 'fork'
  )
}
