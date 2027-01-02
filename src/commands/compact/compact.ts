import chalk from 'chalk'
import { getSystemPrompt } from '../../constants/prompts.js'
import { getSystemContext, getUserContext } from '../../context.js'
import { getShortcutDisplay } from '../../keybindings/shortcutFormat.js'
import { shouldColdCompact } from '../../services/compact/autoCompact.js'
import {
  type CompactionResult,
  CompactionFailedError,
  compactConversation,
  ERROR_MESSAGE_INCOMPLETE_RESPONSE,
  ERROR_MESSAGE_NOT_ENOUGH_MESSAGES,
  ERROR_MESSAGE_USER_ABORT,
  mergeHookInstructions,
  throwIfPreCompactBlocked,
} from '../../services/compact/compact.js'
import { suppressCompactWarning } from '../../services/compact/compactWarningState.js'
import { microcompactMessages } from '../../services/compact/microCompact.js'
import { runPostCompactCleanup } from '../../services/compact/postCompactCleanup.js'
import {
  isReactiveOnlyMode,
  summarizeForReactiveCompact,
} from '../../services/compact/reactiveCompact.js'
import { roughTokenCountEstimationForMessages } from '../../services/tokenEstimation.js'
import { getPermissionContext } from '../../utils/contextLayers.js'
import type { ToolUseContext } from '../../Tool.js'
import type { LocalCommandCall } from '../../types/command.js'
import type { Message } from '../../types/message.js'
import { hasExactErrorMessage } from '../../utils/errors.js'
import { executePreCompactHooks } from '../../utils/hooks.js'
import { logError } from '../../utils/log.js'
import { getMessagesAfterCompactBoundary } from '../../utils/messages.js'
import { getUpgradeMessage } from '../../utils/model/contextWindowUpgradeCheck.js'
import {
  buildEffectiveSystemPrompt,
  type SystemPrompt,
} from '../../utils/systemPrompt.js'
import { logCompactionOtelEvent } from '../../utils/telemetry/events.js'

export const call: LocalCommandCall = async (args, context) => {
  const { abortController } = context
  let { messages } = context

  // REPL keeps snipped messages for UI scrollback — project so the compact
  // model doesn't summarize content that was intentionally removed.
  messages = getMessagesAfterCompactBoundary(messages)

  if (messages.length === 0) {
    throw new Error('No messages to compact')
  }

  const customInstructions = args.trim()

  try {
    // Reactive-only mode: route /compact through the reactive path.
    const model = context.options.mainLoopModel
    if (isReactiveOnlyMode(model)) {
      return await compactViaReactive(messages, context, customInstructions)
    }

    // Fall back to traditional compaction
    // Run microcompact first to reduce tokens before summarization
    const microcompactResult = await microcompactMessages(messages, context)
    const messagesForCompact = microcompactResult.messages

    const result = await compactConversation(
      messagesForCompact,
      context,
      await getCacheSharingParams(context, messagesForCompact),
      false,
      customInstructions,
      false,
      undefined,
      shouldColdCompact(),
      undefined,
      notification =>
        context.onQueryEvent?.({ type: 'notification', notification }),
      event => context.onQueryEvent?.(event),
    )

    // Suppress the "Context left until auto-compact" warning after successful compaction
    suppressCompactWarning()

    getUserContext.cache.clear?.()
    runPostCompactCleanup(undefined, context.setAppState)

    return {
      type: 'compact',
      compactionResult: result,
      displayText: buildDisplayText(context, result.userDisplayMessage),
    }
  } catch (error) {
    context.onCompactEvent?.({
      type: 'sdk_status',
      status: null,
      metadata: {
        compactResult: 'failed',
        compactError: error instanceof Error ? error.message : String(error),
      },
    })
    if (abortController.signal.aborted) {
      throw new Error('Compaction canceled.')
    } else if (hasExactErrorMessage(error, ERROR_MESSAGE_NOT_ENOUGH_MESSAGES)) {
      throw new Error(ERROR_MESSAGE_NOT_ENOUGH_MESSAGES)
    } else if (hasExactErrorMessage(error, ERROR_MESSAGE_INCOMPLETE_RESPONSE)) {
      throw new Error(ERROR_MESSAGE_INCOMPLETE_RESPONSE)
    } else if (error instanceof CompactionFailedError) {
      throw error
    } else {
      logError(error)
      throw new Error(
        `Error during compaction: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }
}

async function compactViaReactive(
  messages: Message[],
  context: ToolUseContext,
  customInstructions: string,
): Promise<{
  type: 'compact'
  compactionResult: CompactionResult
  displayText: string
}> {
  context.onCompactEvent?.({
    type: 'compact_progress',
    event: { type: 'hooks_start', hookType: 'pre_compact' },
  })
  context.onCompactEvent?.({ type: 'sdk_status', status: 'compacting' })
  const startTime = performance.now()
  let compactError: string | undefined
  const preTokens = roughTokenCountEstimationForMessages(messages)
  let postTokens: number | undefined

  try {
    // Hooks and cache-param build are independent — run concurrently.
    // getCacheSharingParams walks all tools to build the system prompt;
    // pre-compact hooks spawn subprocesses. Neither depends on the other.
    const [hookResult, cacheSafeParams] = await Promise.all([
      executePreCompactHooks(
        { trigger: 'manual', customInstructions: customInstructions || null },
        context.abortController.signal,
      ),
      getCacheSharingParams(context, messages),
    ])
    throwIfPreCompactBlocked(hookResult, notification =>
      context.onQueryEvent?.({ type: 'notification', notification }),
    )
    const mergedInstructions = mergeHookInstructions(
      customInstructions,
      hookResult.newCustomInstructions,
    )

    context.onCompactEvent?.({ type: 'stream_mode', mode: 'requesting' })
    context.onQueryEvent?.({ type: 'response_length', op: 'reset' })
    context.onCompactEvent?.({
      type: 'compact_progress',
      event: { type: 'compact_start' },
    })

    const outcome = await summarizeForReactiveCompact(
      messages,
      cacheSafeParams,
      { customInstructions: mergedInstructions, trigger: 'manual' },
    )

    if (!outcome.ok) {
      // The outer catch in `call` translates these: aborted → "Compaction
      // canceled." (via abortController.signal.aborted check), NOT_ENOUGH and
      // CompactionFailedError → re-thrown as-is, everything else → "Error
      // during compaction: …".
      switch (outcome.reason) {
        case 'too_few_groups':
          throw new Error(ERROR_MESSAGE_NOT_ENOUGH_MESSAGES)
        case 'aborted':
          throw new Error(ERROR_MESSAGE_USER_ABORT)
        case 'exhausted':
          throw new CompactionFailedError(
            'Compaction failed · conversation could not be reduced below the context limit',
          )
        case 'media_unstrippable':
          throw new CompactionFailedError(
            'Compaction failed · attached media exceeds size limits',
          )
        case 'error':
          throw new CompactionFailedError(
            `Error during compaction: ${outcome.detail || 'unknown error'}`,
          )
      }
    }

    const boundary = outcome.result.boundaryMarker
    if (
      boundary.subtype === 'compact_boundary' &&
      'compactMetadata' in boundary
    ) {
      postTokens = boundary.compactMetadata.postTokens
    }

    // Mirrors the post-success cleanup in tryReactiveCompact;
    // processSlashCommand also calls resetMicrocompactState for all
    // type:'compact' results.
    runPostCompactCleanup(undefined, context.setAppState)
    suppressCompactWarning()
    getUserContext.cache.clear?.()

    // summarizeForReactiveCompact runs PostCompact hooks but not PreCompact
    // — both callers (here and tryReactiveCompact) run PreCompact outside so
    // they can merge its userDisplayMessage with PostCompact's here. This
    // caller additionally runs it concurrently with getCacheSharingParams.
    const combinedMessage =
      [hookResult.userDisplayMessage, outcome.result.userDisplayMessage]
        .filter(Boolean)
        .join('\n') || undefined

    return {
      type: 'compact',
      compactionResult: {
        ...outcome.result,
        userDisplayMessage: combinedMessage,
      },
      displayText: buildDisplayText(context, combinedMessage),
    }
  } catch (error) {
    compactError =
      error instanceof Error ? error.message : 'reactive compaction failed'
    throw error
  } finally {
    context.onCompactEvent?.({ type: 'stream_mode', mode: 'requesting' })
    context.onQueryEvent?.({ type: 'response_length', op: 'reset' })
    context.onCompactEvent?.({
      type: 'compact_progress',
      event: { type: 'compact_end' },
    })
    logCompactionOtelEvent({
      trigger: 'manual',
      success: !compactError,
      durationMs: performance.now() - startTime,
      preTokens,
      postTokens,
      error: compactError,
    })
    context.onCompactEvent?.({
      type: 'sdk_status',
      status: null,
      metadata: {
        compactResult: compactError ? 'failed' : 'success',
        ...(compactError && { compactError }),
      },
    })
  }
}

function buildDisplayText(
  context: ToolUseContext,
  userDisplayMessage?: string,
): string {
  const upgradeMessage = getUpgradeMessage('tip')
  const expandShortcut = getShortcutDisplay(
    'app:toggleTranscript',
    'Global',
    'ctrl+o',
  )
  const dimmed = [
    ...(context.options.verbose
      ? []
      : [`(${expandShortcut} to see full summary)`]),
    ...(userDisplayMessage ? [userDisplayMessage] : []),
    ...(upgradeMessage ? [upgradeMessage] : []),
  ]
  return chalk.dim('Compacted ' + dimmed.join('\n'))
}

async function getCacheSharingParams(
  context: ToolUseContext,
  forkContextMessages: Message[],
): Promise<{
  systemPrompt: SystemPrompt
  userContext: { [k: string]: string }
  systemContext: { [k: string]: string }
  toolUseContext: ToolUseContext
  forkContextMessages: Message[]
}> {
  const appState = context.getAppState()
  const defaultSysPrompt = await getSystemPrompt(
    context.options.tools,
    context.options.mainLoopModel,
    Array.from(
      getPermissionContext(context).additionalWorkingDirectories.keys(),
    ),
  )
  const systemPrompt = buildEffectiveSystemPrompt({
    mainThreadAgentDefinition: undefined,
    toolUseContext: context,
    customSystemPrompt: context.options.customSystemPrompt,
    defaultSystemPrompt: defaultSysPrompt,
    appendSystemPrompt: context.options.appendSystemPrompt,
  })
  const [userContext, systemContext] = await Promise.all([
    getUserContext(),
    getSystemContext(appState.cacheBreakerPhrase),
  ])
  return {
    systemPrompt,
    userContext,
    systemContext,
    toolUseContext: context,
    forkContextMessages,
  }
}
