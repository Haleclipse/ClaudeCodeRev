import { feature } from 'bun:bundle'
import { getSessionId, getTotalOutputTokens } from '../bootstrap/state.js'
import { getGoalHooks } from '../utils/sessionGoal.js'
import { getShortcutDisplay } from '../keybindings/shortcutFormat.js'
import { isExtractModeActive } from '../memdir/paths.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { hasRunningAgentTasks, hasRunningShellTasks } from '../Task.js'
import {
  type HostEvent,
  type ToolNotification,
  type ToolStateEvent,
  type ToolUseContext,
  toolMatchesName,
} from '../Tool.js'
import type { HookProgress } from '../types/hooks.js'
import type {
  AssistantMessage,
  Message,
  RequestStartEvent,
  StopHookInfo,
  StreamEvent,
  TombstoneMessage,
  ToolUseSummaryMessage,
} from '../types/message.js'
import { createAttachmentMessage } from '../utils/attachments.js'
import { cleanupComputerUseAfterTurn } from '../utils/computerUse/cleanup.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import type { REPLHookContext } from '../utils/hooks/postSamplingHooks.js'
import {
  getSessionHooks,
  isHookEqual,
} from '../utils/hooks/sessionHooks.js'
import {
  executeStopHooks,
  executeTaskCompletedHooks,
  executeTeammateIdleHooks,
  getStopHookMessage,
  getTaskCompletedHookMessage,
  getTeammateIdleHookMessage,
} from '../utils/hooks.js'
import {
  createStopHookSummaryMessage,
  createSystemMessage,
  createUserInterruptionMessage,
  createUserMessage,
} from '../utils/messages.js'
import { enqueueSdkEvent } from '../utils/sdkEventQueue.js'
import type { PromptHook } from '../utils/settings/types.js'
import type { SystemPrompt } from '../utils/systemPromptType.js'
import { getTaskListId, listTasks } from '../utils/tasks.js'
import { getAgentName, getTeamName, isTeammate } from '../utils/teammate.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const extractMemoriesModule = feature('EXTRACT_MEMORIES')
  ? (require('../services/extractMemories/extractMemories.js') as typeof import('../services/extractMemories/extractMemories.js'))
  : null
const jobClassifierModule =
  require('../jobs/classifier.js') as typeof import('../jobs/classifier.js')
const classifierSummaryModule =
  require('../jobs/classifierSummary.js') as typeof import('../jobs/classifierSummary.js')
const briefGateModule =
  require('../tools/BriefTool/status.js') as typeof import('../tools/BriefTool/status.js')
const briefPromptModule =
  require('../tools/BriefTool/prompt.js') as typeof import('../tools/BriefTool/prompt.js')

/* eslint-enable @typescript-eslint/no-require-imports */

import { getMainThreadAgentType } from '../bootstrap/state.js'
import { getReplBridgeHandle } from '../bridge/replBridgeHandle.js'
import type { QuerySource } from '../constants/querySource.js'
import type { ClassifierJobState } from '../jobs/classifier.js'
import { getJobShortId } from '../jobs/state.js'
import { getQuerySourceCategory } from '../services/analytics/querySourceCategory.js'
import { executeAutoDream } from '../services/autoDream/autoDream.js'
import { executePromptSuggestion } from '../services/PromptSuggestion/promptSuggestion.js'
import { isBgSession } from '../utils/concurrentSessions.js'
import { getPermissionContext } from '../utils/contextLayers.js'
import {
  isBareMode,
  isEnvDefinedFalsy,
  isEnvTruthy,
} from '../utils/envUtils.js'
import {
  createCacheSafeParams,
  saveCacheSafeParams,
} from '../utils/forkedAgent.js'

type StopHookResult = {
  blockingErrors: Message[]
  preventContinuation: boolean
}

// Stop hooks of a turn that ends early, leaving the next one to its scheduled
// wakeup: their messages and errors surface as usual, but a block or a
// stop-continuation is only logged
export async function* handleStopHooksForYield(
  messagesForQuery: Message[],
  assistantMessages: AssistantMessage[],
  systemPrompt: SystemPrompt,
  userContext: { [k: string]: string },
  systemContext: { [k: string]: string },
  toolUseContext: ToolUseContext,
  querySource: QuerySource,
  stopHookActive?: boolean,
): AsyncGenerator<
  | StreamEvent
  | RequestStartEvent
  | Message
  | TombstoneMessage
  | ToolUseSummaryMessage
  | ToolNotification
  | Extract<HostEvent, { type: 'os_notification' }>,
  void
> {
  const messages = [...messagesForQuery, ...assistantMessages]
  if (querySource.startsWith('repl_main_thread') || querySource === 'sdk') {
    saveCacheSafeParams(
      createCacheSafeParams({
        messages,
        systemPrompt,
        userContext,
        systemContext,
        toolUseContext,
        querySource,
      }),
    )
  }
  if (feature('CHICAGO_MCP') && !toolUseContext.agentId) {
    try {
      yield* cleanupComputerUseAfterTurn(toolUseContext)
    } catch {}
  }

  const hookStartTime = Date.now()
  try {
    const generator = executeStopHooks(
      getPermissionContext(toolUseContext).mode,
      toolUseContext.abortController.signal,
      undefined,
      stopHookActive,
      toolUseContext.agentId,
      toolUseContext,
      messages,
      toolUseContext.agentType,
    )
    const hookErrors: string[] = []
    for await (const result of generator) {
      if (result.message) {
        yield result.message
        if (result.message.type === 'attachment') {
          const attachment = result.message.attachment
          if (
            'hookEvent' in attachment &&
            (attachment.hookEvent === 'Stop' ||
              attachment.hookEvent === 'SubagentStop')
          ) {
            if (attachment.type === 'hook_non_blocking_error') {
              hookErrors.push(
                attachment.stderr || `Exit code ${attachment.exitCode}`,
              )
            } else if (attachment.type === 'hook_error_during_execution') {
              hookErrors.push(attachment.content)
            }
          }
        }
      }
      if (result.blockingError || result.preventContinuation) {
        logForDebugging(
          `[loop-tick] Stop hook block discarded (turn is yielding to a cron): ${result.blockingError?.blockingError ?? result.stopReason ?? 'preventContinuation'}`,
        )
      }
    }
    if (hookErrors.length > 0) {
      const expandShortcut = getShortcutDisplay(
        'app:toggleTranscript',
        'Global',
        'ctrl+o',
      )
      yield {
        type: 'notification',
        notification: {
          key: 'stop-hook-error',
          text: `Stop hook error occurred \u00b7 ${expandShortcut} to see`,
          priority: 'immediate',
        },
      }
    }
  } catch (error) {
    logEvent('tengu_stop_hook_error', {
      duration: Date.now() - hookStartTime,
      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
    })
    yield createSystemMessage(
      `Stop hook failed: ${errorMessage(error)}`,
      'warning',
    )
  }
}

export async function* handleStopHooks(
  messagesForQuery: Message[],
  assistantMessages: AssistantMessage[],
  systemPrompt: SystemPrompt,
  userContext: { [k: string]: string },
  systemContext: { [k: string]: string },
  toolUseContext: ToolUseContext,
  querySource: QuerySource,
  stopHookActive?: boolean,
  // Job classifier state from queryLoop
  classifierJobState?: ClassifierJobState | null,
): AsyncGenerator<
  | StreamEvent
  | RequestStartEvent
  | Message
  | TombstoneMessage
  | ToolUseSummaryMessage
  | ToolNotification
  | ToolStateEvent
  | Extract<HostEvent, { type: 'os_notification' }>,
  StopHookResult
> {
  const hookStartTime = Date.now()

  const stopHookContext: REPLHookContext = {
    messages: [...messagesForQuery, ...assistantMessages],
    systemPrompt,
    userContext,
    systemContext,
    toolUseContext,
    querySource,
  }
  // Only save params for main session queries — subagents must not overwrite.
  // Outside the prompt-suggestion gate: the REPL /btw command and the
  // side_question SDK control_request both read this snapshot, and neither
  // depends on prompt suggestions being enabled.
  if (querySource.startsWith('repl_main_thread') || querySource === 'sdk') {
    saveCacheSafeParams(createCacheSafeParams(stopHookContext))
  }

  // Classify the turn: a background session (or one FleetView is watching)
  // writes its job state, a remote one publishes a post-turn summary
  const surfaces = classifierSummaryModule
      ? classifierSummaryModule.detectSurfaces()
      : null,
    sinks = surfaces ? classifierSummaryModule.sinksFor(surfaces) : null,
    engine = sinks ? classifierSummaryModule.engineFor(sinks) : null
  if (
    classifierJobState &&
    engine &&
    getQuerySourceCategory(querySource) === 'main' &&
    !toolUseContext.agentId
  ) {
    classifierJobState.lastEmittedDetail = ''
    if (sinks!.has('summary')) {
      yield { type: 'post_turn_summary', value: null }
    }
    classifierJobState.onClassified = (result, midturn) => {
      if (midturn || !sinks!.has('summary')) return
      const summary =
        classifierSummaryModule.classifiedToPostTurnSummary(result)
      toolUseContext.setAppState(prev =>
        prev.postTurnSummary?.status_category === summary.status_category &&
        prev.postTurnSummary.status_detail === summary.status_detail
          ? prev
          : { ...prev, postTurnSummary: summary },
      )
      toolUseContext.sessionState?.notifyMetadataChanged({
        post_turn_summary: summary,
      })
      getReplBridgeHandle()?.reportMetadata({ post_turn_summary: summary })
      enqueueSdkEvent({
        type: 'system',
        subtype: 'post_turn_summary',
        summarizes_uuid: assistantMessages.at(-1)?.uuid ?? '',
        ...summary,
      })
    }
    const agentType = getMainThreadAgentType(),
      agent = agentType
        ? toolUseContext.options.agentDefinitions.activeAgents.find(
            definition => definition.agentType === agentType,
          )
        : undefined,
      // Every assistant message in context, so the tool counts and the text
      // cover earlier turns too
      assistantHistory = stopHookContext.messages.filter(
        (m): m is AssistantMessage => m.type === 'assistant',
      ),
      lastPrompt = stopHookContext.messages.findLast(
        m =>
          m.type === 'user' &&
          !m.isMeta &&
          typeof m.message.content === 'string',
      )
    if (
      lastPrompt?.type === 'user' &&
      typeof lastPrompt.message.content === 'string'
    )
      jobClassifierModule.captureLatestAsk(
        classifierJobState,
        lastPrompt.message.content,
      )
    const classification = jobClassifierModule
      .classifyAndPush(
        classifierJobState,
        getJobShortId(),
        agent?.agentType ?? 'bg',
        '',
        assistantHistory,
        hasRunningAgentTasks(toolUseContext.taskRegistry.all()),
        engine,
        surfaces!,
      )
      .catch(error => {
        logForDebugging(`[classifier] error: ${errorMessage(error)}`, {
          level: 'error',
        })
      })
    // Let state.json be written before the turn returns
    if (isBgSession() || querySource === 'sdk')
      await Promise.race([
        classification,
        // eslint-disable-next-line no-restricted-syntax -- sleep() has no .unref(); timer must not block exit
        new Promise<void>(resolve => setTimeout(resolve, 60_000).unref()),
      ])
  }

  // Template job classification: when running as a dispatched job, classify
  // state after each turn. Gate on repl_main_thread so background forks
  // (extract-memories, auto-dream) don't pollute the timeline with their own
  // assistant messages. Await the classifier so state.json is written before
  // the turn returns — otherwise `claude list` shows stale state for the gap.
  // Env key hardcoded (vs importing JOB_ENV_KEY from jobs/state) to match the
  // require()-gated jobs/ import pattern above; spawn.test.ts asserts the
  // string matches.
  if (
    feature('TEMPLATES') &&
    process.env.CLAUDE_JOB_DIR &&
    querySource.startsWith('repl_main_thread') &&
    !toolUseContext.agentId
  ) {
    // Full turn history — assistantMessages resets each queryLoop iteration,
    // so tool calls from earlier iterations (Agent spawn, then summary) need
    // messagesForQuery to be visible in the tool-call summary.
    const turnAssistantMessages = stopHookContext.messages.filter(
      (m): m is AssistantMessage => m.type === 'assistant',
    )
    const p = jobClassifierModule!
      .classifyAndWriteState(process.env.CLAUDE_JOB_DIR, turnAssistantMessages)
      .catch(err => {
        logForDebugging(`[job] classifier error: ${errorMessage(err)}`, {
          level: 'error',
        })
      })
    await Promise.race([
      p,
      // eslint-disable-next-line no-restricted-syntax -- sleep() has no .unref(); timer must not block exit
      new Promise<void>(r => setTimeout(r, 60_000).unref()),
    ])
  }
  // --bare / SIMPLE: skip background bookkeeping (prompt suggestion,
  // memory extraction, auto-dream). Scripted -p calls don't want auto-memory
  // or forked agents contending for resources during shutdown.
  if (!isBareMode()) {
    // Inline env check for dead code elimination in external builds
    if (!isEnvDefinedFalsy(process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION)) {
      void executePromptSuggestion(
        stopHookContext,
        classifierJobState?.lastResult,
      )
    }
    if (
      feature('EXTRACT_MEMORIES') &&
      !toolUseContext.agentId &&
      isExtractModeActive()
    ) {
      // Fire-and-forget in both interactive and non-interactive. For -p/SDK,
      // print.ts drains the in-flight promise after flushing the response
      // but before gracefulShutdownSync (see drainPendingExtraction).
      void extractMemoriesModule!.executeExtractMemories(
        stopHookContext,
        toolUseContext.appendSystemMessage,
      )
    }
    if (!toolUseContext.agentId) {
      void executeAutoDream(stopHookContext, toolUseContext.appendSystemMessage)
    }
  }

  // chicago MCP: auto-unhide + lock release at turn end.
  // Main thread only — the CU lock is a process-wide module-level variable,
  // so a subagent's stopHooks releasing it leaves the main thread's cleanup
  // seeing isLockHeldLocally()===false → no exit notification, and unhides
  // mid-turn. Subagents don't start CU sessions so this is a pure skip.
  if (feature('CHICAGO_MCP') && !toolUseContext.agentId) {
    // Failures are silent — this is dogfooding cleanup, not critical path
    try {
      yield* cleanupComputerUseAfterTurn(toolUseContext)
    } catch {}
  }

  // Brief mode: a main-thread or SDK turn that ends without calling the Brief
  // tool (and hasn't been reminded this turn, tracked by BRIEF_ENFORCE_SENTINEL)
  // gets one blocking reminder so the model answers again.
  // DISABLE_BRIEF_MODE_STOP_HOOK turns the reminder off.
  let briefReminder: Message | null = null
  if (
    (querySource.startsWith('repl_main_thread') || querySource === 'sdk') &&
    briefGateModule.isBriefEnabled() &&
    !isEnvTruthy(process.env.DISABLE_BRIEF_MODE_STOP_HOOK) &&
    !toolUseContext.agentId &&
    toolUseContext.options.tools.some(t =>
      toolMatchesName(t, briefPromptModule.BRIEF_TOOL_NAME),
    )
  ) {
    try {
      const lastUserIndex = messagesForQuery.findLastIndex(
        m => m.type === 'user' && !m.isMeta && !m.toolUseResult,
      )
      const sinceLastUser = messagesForQuery.slice(lastUserIndex + 1)
      const calledBriefEarlier = sinceLastUser.some(
        m =>
          m.type === 'assistant' &&
          m.message.content.some(
            block =>
              block.type === 'tool_use' &&
              (block.name === briefPromptModule.BRIEF_TOOL_NAME ||
                block.name === briefPromptModule.LEGACY_BRIEF_TOOL_NAME),
          ),
      )
      const calledBrief =
        calledBriefEarlier ||
        assistantMessages.some(m =>
          m.message.content.some(
            block =>
              block.type === 'tool_use' &&
              (block.name === briefPromptModule.BRIEF_TOOL_NAME ||
                block.name === briefPromptModule.LEGACY_BRIEF_TOOL_NAME),
          ),
        )
      const alreadyReminded =
        !calledBrief &&
        sinceLastUser.some(
          m =>
            m.type === 'user' &&
            m.isMeta &&
            typeof m.message.content === 'string' &&
            m.message.content.includes(
              briefPromptModule.BRIEF_ENFORCE_SENTINEL,
            ),
        )
      if (!calledBrief && !alreadyReminded) {
        briefReminder = createUserMessage({
          content: `${briefPromptModule.BRIEF_ENFORCE_SENTINEL} ${briefGateModule.getBriefEnforceText()}`,
          isMeta: true,
        })
        yield briefReminder
      }
    } catch (error) {
      logForDebugging(`Brief mode enforcement failed: ${errorMessage(error)}`, {
        level: 'error',
      })
    }
  }

  // A second injected message, carried along with briefReminder
  let followUpReminder: Message | null = null
  let handlerFailed = false
  // The goal hook taken out of this turn's Stop hooks, added back when done
  let deferredGoalHook: PromptHook | undefined

  try {
    const blockingErrors: Message[] = []
    if (briefReminder) blockingErrors.push(briefReminder)
    if (followUpReminder) blockingErrors.push(followUpReminder)
    const appState = toolUseContext.getAppState()
    const permissionMode = getPermissionContext(toolUseContext).mode
    const activeGoal = appState.activeGoal
    if (activeGoal) {
      const tasks = toolUseContext.taskRegistry.all()
      // The goal is not evaluated while background work is still running
      if (hasRunningAgentTasks(tasks) || hasRunningShellTasks(tasks)) {
        deferredGoalHook = getGoalHooks(appState, getSessionId()).find(
          hook => hook.prompt === activeGoal.condition,
        )
        if (deferredGoalHook) {
          toolUseContext.sessionHooksRegistry.remove(
            getSessionId(),
            'Stop',
            deferredGoalHook,
          )
          logForDebugging(
            '[goal] evaluation deferred \u2014 background work still running',
          )
        }
      }
    }
    // The hook itself when it is one of the session's Stop hooks
    const findSessionStopHook = (hook?: PromptHook) => {
      if (!hook) return
      const hooks = (
        getSessionHooks(appState, getSessionId(), 'Stop').get('Stop') ?? []
      ).flatMap(matcher => matcher.hooks)
      return hooks.some(sessionHook => isHookEqual(sessionHook, hook))
        ? hook
        : undefined
    }

    const generator = executeStopHooks(
      permissionMode,
      toolUseContext.abortController.signal,
      undefined,
      stopHookActive,
      toolUseContext.agentId,
      toolUseContext,
      // History plus this turn's assistant messages, so hooks see the
      // reply they're stopping on
      stopHookContext.messages,
      toolUseContext.agentType,
    )

    // Consume all progress messages and get blocking errors
    let stopHookToolUseID = ''
    let hookCount = 0
    let preventedContinuation = false
    let stopReason = ''
    let hasOutput = false
    const hookErrors: string[] = []
    const hookInfos: StopHookInfo[] = []

    for await (const result of generator) {
      if (result.message) {
        yield result.message
        // Track toolUseID from progress messages and count hooks
        if (result.message.type === 'progress' && result.message.toolUseID) {
          stopHookToolUseID = result.message.toolUseID
          hookCount++
          // Extract hook command and prompt text from progress data
          const progressData = result.message.data as HookProgress
          if (progressData.command) {
            hookInfos.push({
              command: progressData.command,
              promptText: progressData.promptText,
            })
          }
        }
        // Track errors and output from attachments
        if (result.message.type === 'attachment') {
          const attachment = result.message.attachment
          if (
            'hookEvent' in attachment &&
            (attachment.hookEvent === 'Stop' ||
              attachment.hookEvent === 'SubagentStop')
          ) {
            if (attachment.type === 'hook_non_blocking_error') {
              hookErrors.push(
                attachment.stderr || `Exit code ${attachment.exitCode}`,
              )
              // Non-blocking errors always have output
              hasOutput = true
            } else if (attachment.type === 'hook_error_during_execution') {
              hookErrors.push(attachment.content)
              hasOutput = true
            } else if (attachment.type === 'hook_success') {
              // Check if successful hook produced any stdout/stderr
              if (
                (attachment.stdout && attachment.stdout.trim()) ||
                (attachment.stderr && attachment.stderr.trim())
              ) {
                hasOutput = true
              }
              // A session prompt hook that passed is done: remove it, and
              // when it carries the goal, clear the goal too
              const passedHook = findSessionStopHook(result.hook)
              if (attachment.hookEvent === 'Stop' && passedHook) {
                toolUseContext.sessionHooksRegistry.remove(
                  getSessionId(),
                  'Stop',
                  passedHook,
                )
                const goal = toolUseContext.getAppState().activeGoal
                if (goal?.condition === passedHook.prompt) {
                  // Evaluations taken, this one included, and time and output
                  // tokens spent since set
                  const iterations = goal.iterations + 1,
                    durationMs = Date.now() - goal.setAt,
                    tokens = getTotalOutputTokens() - goal.tokensAtStart
                  yield { type: 'active_goal', value: undefined }
                  if (result.impossible) {
                    yield createAttachmentMessage({
                      type: 'goal_status',
                      met: false,
                      failed: true,
                      condition: passedHook.prompt,
                      reason: result.stopReason,
                      iterations,
                      durationMs,
                      tokens,
                    })
                    logEvent('tengu_goal_failed', {
                      promptLength: passedHook.prompt.length,
                      reasonLength: result.stopReason?.length ?? 0,
                      iterations,
                      durationMs,
                      tokens,
                    })
                    logFeatureBad('goal_met', 'impossible')
                  } else {
                    yield createAttachmentMessage({
                      type: 'goal_status',
                      met: true,
                      condition: passedHook.prompt,
                      reason: result.stopReason,
                      iterations,
                      durationMs,
                      tokens,
                    })
                    logEvent('tengu_goal_achieved', {
                      promptLength: passedHook.prompt.length,
                      iterations,
                      durationMs,
                      tokens,
                    })
                    logFeatureOk('goal_met')
                  }
                }
              }
            }
            // Extract per-hook duration for timing visibility.
            // Hooks run in parallel; match by command + first unassigned entry.
            if ('durationMs' in attachment && 'command' in attachment) {
              const info = hookInfos.find(
                i =>
                  i.command === attachment.command &&
                  i.durationMs === undefined,
              )
              if (info) {
                info.durationMs = attachment.durationMs
              }
            }
          }
        }
      }
      if (result.blockingError) {
        const userMessage = createUserMessage({
          content: getStopHookMessage(result.blockingError),
          isMeta: true, // Hide from UI (shown in summary message instead)
        })
        blockingErrors.push(userMessage)
        yield userMessage
        hasOutput = true
        const blockingHook = findSessionStopHook(result.hook),
          activeGoal = toolUseContext.getAppState().activeGoal
        if (blockingHook && activeGoal?.condition === blockingHook.prompt) {
          // The goal is still open: count the turn instead of reporting an error
          yield {
            type: 'active_goal',
            value: {
              ...activeGoal,
              iterations: activeGoal.iterations + 1,
              lastReason: result.stopReason,
            },
          }
          yield createAttachmentMessage({
            type: 'goal_status',
            met: false,
            condition: blockingHook.prompt,
            reason: result.stopReason,
          })
        } else {
          // Add to hookErrors so it appears in the summary
          hookErrors.push(result.blockingError.blockingError)
        }
      }
      // Check if hook wants to prevent continuation
      if (result.preventContinuation) {
        preventedContinuation = true
        stopReason = result.stopReason || 'Stop hook prevented continuation'
        // Create attachment to track the stopped continuation (for structured data)
        yield createAttachmentMessage({
          type: 'hook_stopped_continuation',
          message: stopReason,
          hookName: 'Stop',
          toolUseID: stopHookToolUseID,
          hookEvent: 'Stop',
        })
      }

      // Check if we were aborted during hook execution
      if (toolUseContext.abortController.signal.aborted) {
        logEvent('tengu_pre_stop_hooks_cancelled', {
          queryChainId: toolUseContext.queryTracking
            ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,

          queryDepth: toolUseContext.queryTracking?.depth,
        })
        yield createUserInterruptionMessage({
          toolUse: false,
        })
        return { blockingErrors: [], preventContinuation: true }
      }
    }

    // Create summary system message if hooks ran
    if (hookCount > 0) {
      yield createStopHookSummaryMessage(
        hookCount,
        hookInfos,
        hookErrors,
        preventedContinuation,
        stopReason,
        hasOutput,
        'suggestion',
        stopHookToolUseID,
      )

      // Send notification about errors (shown in verbose/transcript mode via ctrl+o)
      if (hookErrors.length > 0) {
        const expandShortcut = getShortcutDisplay(
          'app:toggleTranscript',
          'Global',
          'ctrl+o',
        )
        if (!stopHookActive) {
          yield {
            type: 'notification',
            notification: {
              key: 'stop-hook-error',
              text: `Stop hook error occurred \u00b7 ${expandShortcut} to see`,
              priority: 'immediate',
            },
          }
        }
      }
    }

    if (preventedContinuation) {
      return { blockingErrors: [], preventContinuation: true }
    }

    // Collect blocking errors from stop hooks
    if (blockingErrors.length > 0) {
      return { blockingErrors, preventContinuation: false }
    }

    // After Stop hooks pass, run TeammateIdle and TaskCompleted hooks if this is a teammate
    if (isTeammate()) {
      const teammateName = getAgentName() ?? ''
      const teamName = getTeamName() ?? ''
      const teammateBlockingErrors: Message[] = []
      let teammatePreventedContinuation = false
      let teammateStopReason: string | undefined
      // Each hook executor generates its own toolUseID — capture from progress
      // messages (same pattern as stopHookToolUseID at L142), not the Stop ID.
      let teammateHookToolUseID = ''

      // Run TaskCompleted hooks for any in-progress tasks owned by this teammate
      const taskListId = getTaskListId()
      const tasks = await listTasks(taskListId)
      const inProgressTasks = tasks.filter(
        t => t.status === 'in_progress' && t.owner === teammateName,
      )

      for (const task of inProgressTasks) {
        const taskCompletedGenerator = executeTaskCompletedHooks(
          task.id,
          task.subject,
          task.description,
          teammateName,
          teamName,
          permissionMode,
          toolUseContext.abortController.signal,
          undefined,
          toolUseContext,
        )

        for await (const result of taskCompletedGenerator) {
          if (result.message) {
            if (
              result.message.type === 'progress' &&
              result.message.toolUseID
            ) {
              teammateHookToolUseID = result.message.toolUseID
            }
            yield result.message
          }
          if (result.blockingError) {
            const userMessage = createUserMessage({
              content: getTaskCompletedHookMessage(result.blockingError),
              isMeta: true,
            })
            teammateBlockingErrors.push(userMessage)
            yield userMessage
          }
          // Match Stop hook behavior: allow preventContinuation/stopReason
          if (result.preventContinuation) {
            teammatePreventedContinuation = true
            teammateStopReason =
              result.stopReason || 'TaskCompleted hook prevented continuation'
            yield createAttachmentMessage({
              type: 'hook_stopped_continuation',
              message: teammateStopReason,
              hookName: 'TaskCompleted',
              toolUseID: teammateHookToolUseID,
              hookEvent: 'TaskCompleted',
            })
          }
          if (toolUseContext.abortController.signal.aborted) {
            return { blockingErrors: [], preventContinuation: true }
          }
        }
      }

      // Run TeammateIdle hooks
      const teammateIdleGenerator = executeTeammateIdleHooks(
        teammateName,
        teamName,
        permissionMode,
        toolUseContext.abortController.signal,
        undefined,
        toolUseContext,
      )

      for await (const result of teammateIdleGenerator) {
        if (result.message) {
          if (result.message.type === 'progress' && result.message.toolUseID) {
            teammateHookToolUseID = result.message.toolUseID
          }
          yield result.message
        }
        if (result.blockingError) {
          const userMessage = createUserMessage({
            content: getTeammateIdleHookMessage(result.blockingError),
            isMeta: true,
          })
          teammateBlockingErrors.push(userMessage)
          yield userMessage
        }
        // Match Stop hook behavior: allow preventContinuation/stopReason
        if (result.preventContinuation) {
          teammatePreventedContinuation = true
          teammateStopReason =
            result.stopReason || 'TeammateIdle hook prevented continuation'
          yield createAttachmentMessage({
            type: 'hook_stopped_continuation',
            message: teammateStopReason,
            hookName: 'TeammateIdle',
            toolUseID: teammateHookToolUseID,
            hookEvent: 'TeammateIdle',
          })
        }
        if (toolUseContext.abortController.signal.aborted) {
          return { blockingErrors: [], preventContinuation: true }
        }
      }

      if (teammatePreventedContinuation) {
        return { blockingErrors: [], preventContinuation: true }
      }

      if (teammateBlockingErrors.length > 0) {
        return {
          blockingErrors: teammateBlockingErrors,
          preventContinuation: false,
        }
      }
    }

    return { blockingErrors: [], preventContinuation: false }
  } catch (error) {
    handlerFailed = true
    const durationMs = Date.now() - hookStartTime
    logEvent('tengu_stop_hook_error', {
      duration: durationMs,

      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
    })
    // Yield a system message that is not visible to the model for the user
    // to debug their hook.
    yield createSystemMessage(
      `Stop hook failed: ${errorMessage(error)}`,
      'warning',
    )
    const injected: Message[] = []
    if (briefReminder) injected.push(briefReminder)
    if (followUpReminder) injected.push(followUpReminder)
    return {
      blockingErrors: injected,
      preventContinuation: false,
    }
  } finally {
    if (deferredGoalHook) {
      toolUseContext.sessionHooksRegistry.add(
        getSessionId(),
        'Stop',
        '',
        deferredGoalHook,
      )
    }
    if (handlerFailed) {
      logFeatureBad('hook_stop_handler', 'hook_stop_handler_failed')
    } else {
      logFeatureOk('hook_stop_handler')
    }
  }
}
