/**
 * Reactive compact: instead of compacting ahead of the context limit, let the
 * API reject the request (prompt too long / media too large), then summarize
 * the oldest API-round groups and retry with the newest rounds kept verbatim.
 */

import {
  getIsNonInteractiveSession,
  getSdkBetas,
  markPostCompaction,
} from '../../bootstrap/state.js'
import type { QuerySource } from '../../constants/querySource.js'
import { resetMemorySelector } from '../../memdir/memorySelector.js'
import type { ToolUseContext } from '../../Tool.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  HookResultMessage,
  Message,
  StreamEvent,
} from '../../types/message.js'
import {
  createAttachmentMessage,
  getAgentListingDeltaAttachment,
  getDeferredToolsDeltaAttachment,
  getMcpInstructionsDeltaAttachment,
} from '../../utils/attachments.js'
import { getContextWindowForModel } from '../../utils/context.js'
import {
  analyzeContext,
  tokenStatsToStatsigMetrics,
} from '../../utils/contextAnalysis.js'
import { getPermissionContext, getEffortValue } from '../../utils/contextLayers.js'
import { logForDebugging } from '../../utils/debug.js'
import { getSupportedEffortLevel } from '../../utils/effort.js'
import { errorMessage } from '../../utils/errors.js'
import { cacheToObject } from '../../utils/fileStateCache.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import {
  executePostCompactHooks,
  executePreCompactHooks,
} from '../../utils/hooks.js'
import { logError } from '../../utils/log.js'
import {
  createCompactBoundaryMessage,
  isCompactBoundaryMessage,
} from '../../utils/messages.js'
import { getCanonicalName } from '../../utils/model/model.js'
import { processSessionStartHooks } from '../../utils/sessionStart.js'
import { reAppendSessionMetadata } from '../../utils/sessionStorage.js'
import { logCompactionOtelEvent } from '../../utils/telemetry/events.js'
import { tokenCountWithEstimation } from '../../utils/tokens.js'
import { extractDiscoveredToolNames } from '../../utils/toolSearch.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import {
  isMainThreadQuerySource,
  normalizeQuerySourceForTelemetry,
} from '../analytics/querySourceCategory.js'
import {
  isMediaSizeErrorMessage,
  isPromptTooLongMessage,
  startsWithApiErrorPrefix,
} from '../api/errors.js'
import {
  isPromptCacheBreakDetectionEnabled,
  notifyCompaction,
} from '../api/promptCacheBreakDetection.js'
import { logPermissionContextForAnts } from '../internalLogging.js'
import { roughTokenCountEstimationForMessages } from '../tokenEstimation.js'
import {
  getServedAutoCompactWindow,
  isAutoCompactEnabled,
} from './autoCompact.js'
import {
  annotateBoundaryWithPreservedSegment,
  buildPostCompactMessages,
  type CompactionResult,
  createAsyncAgentAttachmentsIfNeeded,
  createPlanAttachmentIfNeeded,
  createPlanModeAttachmentIfNeeded,
  createPostCompactFileAttachments,
  createSkillAttachmentIfNeeded,
  POST_COMPACT_MAX_FILES_TO_RESTORE,
} from './compact.js'
import {
  type GroupedSummaryFailureReason,
  type GroupedSummaryResult,
  summarizeGroupsForReactiveCompact,
} from './compactGroupSummary.js'
import { suppressCompactWarning } from './compactWarningState.js'
import { runPostCompactCleanup } from './postCompactCleanup.js'
import type {
  PrecomputedSwap,
  PrecomputeFailure,
  PrecomputeOutcome,
} from './precomputedCompact.js'

type GroupedSummary = Extract<GroupedSummaryResult, { ok: true }>['result']

export type ReactiveCompactOutcome =
  | { ok: true; result: CompactionResult }
  | { ok: false; reason: GroupedSummaryFailureReason; detail?: string }

/**
 * Whether reactive compaction applies (GrowthBook tengu_cobalt_raccoon):
 * tryReactiveCompact handles a prompt-too-long or media-size error. Off for
 * non-interactive sessions.
 */
export function isReactiveCompactAllowed(): boolean {
  if (getIsNonInteractiveSession()) return false
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_cobalt_raccoon', false)
}

/**
 * Reactive-only mode: proactive autocompact is suppressed and prompt-too-long
 * is handled by tryReactiveCompact. Also off for models whose context window is
 * not 1M, and for models with a served auto-compact window.
 */
export function isReactiveCompactEnabled(model: string): boolean {
  if (!isReactiveCompactAllowed()) return false
  if (getContextWindowForModel(model, getSdkBetas()) !== 1_000_000) return false
  const canonicalModel = getCanonicalName(model)
  if (getServedAutoCompactWindow(canonicalModel) !== undefined) return false
  return true
}

export { isReactiveCompactEnabled as isReactiveOnlyMode }

/** A prompt-too-long API error the query loop holds back for recovery. */
export function isWithheldPromptTooLong(
  msg: Message | StreamEvent | undefined,
): msg is AssistantMessage {
  return msg?.type === 'assistant' && isPromptTooLongMessage(msg)
}

/** A media-size API error the query loop holds back for recovery. */
export function isWithheldMediaSizeError(
  msg: Message | StreamEvent | undefined,
): msg is AssistantMessage {
  return msg?.type === 'assistant' && isMediaSizeErrorMessage(msg)
}

/**
 * Called by the query loop after it withheld a prompt-too-long or media-size
 * error. Runs PreCompact hooks (which can block), the grouped summary, and
 * post-compact cleanup; a precomputed summary replaces the hooks and the
 * summary run. Returns null when reactive compact does not apply or fails; the
 * caller then surfaces the withheld error.
 */
export async function tryReactiveCompact(params: {
  hasAttempted: boolean
  querySource: QuerySource | undefined
  aborted: boolean
  messages: Message[]
  cacheSafeParams: CacheSafeParams
  precomputed?: PrecomputedSwap
  /** What became of the precompute, for telemetry */
  precomputeOutcome?: PrecomputeOutcome
  /** When the query loop started on the rejection (performance.now()) */
  userWaitStartedAt?: number
  /** Tokens over the limit, from the rejection; seeds the first split */
  initialTokenGap?: number
}): Promise<CompactionResult | null> {
  const {
    hasAttempted,
    querySource,
    aborted,
    messages,
    cacheSafeParams,
    precomputed,
    precomputeOutcome,
    initialTokenGap,
  } = params
  const precomputedKind = precomputeOutcome?.kind
  const precomputedFailureCause =
    precomputeOutcome?.kind === 'failed'
      ? precomputeOutcome.failure.cause
      : undefined
  const shouldAttempt =
    !hasAttempted &&
    querySource !== 'compact' &&
    isAutoCompactEnabled() &&
    !aborted &&
    isReactiveCompactAllowed()
  if (!shouldAttempt) return null

  const { toolUseContext } = cacheSafeParams
  const effortLevel = getSupportedEffortLevel(
    toolUseContext.options.mainLoopModel,
    getEffortValue(toolUseContext),
  )
  logEvent('tengu_reactive_compact_triggered', {
    ...(effortLevel && {
      effort_level:
        effortLevel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
    querySource: normalizeQuerySourceForTelemetry(
      querySource,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    precomputed: precomputed !== undefined,
    precomputedKind:
      precomputedKind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    precomputedFailureCause:
      precomputedFailureCause as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })

  void logPermissionContextForAnts(
    getPermissionContext(toolUseContext),
    'summary',
  )

  const startTime = params.userWaitStartedAt ?? performance.now()
  const { hookResult, summarize } = precomputed
    ? {
        // The hooks ran when the summary was started
        hookResult: {
          userDisplayMessage: precomputed.preCompactHookDisplay,
          blockedBy: undefined,
        },
        summarize: () => {
          toolUseContext.onCompactEvent?.({
            type: 'sdk_status',
            status: 'compacting',
          })
          return reactiveCompactOnPromptTooLong({
            compactResult: precomputed.compactResult,
            messagesToPreserve: [
              ...precomputed.compactResult.messagesToPreserve,
              ...precomputed.messagesSince,
            ],
            preCompactMessages: messages,
            preCompactTokens: tokenCountWithEstimation(messages),
            startTime,
            cacheSafeParams,
            querySource,
            trigger: 'auto',
            precomputed: true,
            precomputeTelemetry: {
              statusAtPTL: precomputed.statusAtPTL,
              leadMs: precomputed.leadMs,
              totalMs: precomputed.totalMs,
              borrowed: precomputed.borrowed,
              messagesSinceTokens: roughTokenCountEstimationForMessages(
                precomputed.messagesSince,
              ),
            },
          })
        },
      }
    : await (async () => {
        toolUseContext.onCompactEvent?.({
          type: 'compact_progress',
          event: { type: 'hooks_start', hookType: 'pre_compact' },
        })
        toolUseContext.onCompactEvent?.({
          type: 'sdk_status',
          status: 'compacting',
        })
        const hookResult = await executePreCompactHooks(
          { trigger: 'auto', customInstructions: null },
          toolUseContext.abortController.signal,
        ).catch(error => {
          logError(error)
          return {} as Awaited<ReturnType<typeof executePreCompactHooks>>
        })
        return {
          hookResult,
          summarize: () =>
            summarizeForReactiveCompact(messages, cacheSafeParams, {
              customInstructions: hookResult.newCustomInstructions,
              userWaitStartedAt: startTime,
              querySource,
              initialTokenGap,
              precomputedKind,
              precomputedFailureCause,
            }),
        }
      })()
  if (hookResult.blockedBy) {
    logForDebugging(
      `Reactive compact blocked by PreCompact hook: ${hookResult.blockedBy}`,
    )
    toolUseContext.onCompactEvent?.({
      type: 'compact_progress',
      event: { type: 'compact_end' },
    })
    toolUseContext.onCompactEvent?.({ type: 'sdk_status', status: null })
    return null
  }

  toolUseContext.onCompactEvent?.({
    type: 'compact_progress',
    event: { type: 'compact_start' },
  })
  const outcome = await summarize().catch((error): ReactiveCompactOutcome => {
    const detail = errorMessage(error)
    if (startsWithApiErrorPrefix(detail)) {
      logForDebugging(`Reactive compact API call failed: ${detail}`, {
        level: 'error',
      })
    } else {
      logError(error)
    }
    return { ok: false, reason: 'error', detail }
  })
  toolUseContext.onCompactEvent?.({
    type: 'compact_progress',
    event: { type: 'compact_end' },
  })

  const preTokens = tokenCountWithEstimation(messages)
  if (!outcome.ok) {
    const compactError =
      outcome.reason === 'error'
        ? (outcome.detail ?? outcome.reason)
        : outcome.reason
    logCompactionOtelEvent({
      trigger: 'auto',
      success: false,
      durationMs: performance.now() - startTime,
      preTokens,
      error: compactError,
    })
    toolUseContext.onCompactEvent?.({
      type: 'sdk_status',
      status: null,
      metadata: { compactResult: 'failed', compactError },
    })
    return null
  }

  const boundary = outcome.result.boundaryMarker
  logCompactionOtelEvent({
    trigger: 'auto',
    success: true,
    durationMs: performance.now() - startTime,
    preTokens,
    postTokens: isCompactBoundaryMessage(boundary)
      ? boundary.compactMetadata.postTokens
      : undefined,
  })
  toolUseContext.onCompactEvent?.({
    type: 'sdk_status',
    status: null,
    metadata: { compactResult: 'success' },
  })

  runPostCompactCleanup(
    querySource,
    toolUseContext.setAppState,
    toolUseContext.agentId,
  )
  if (isMainThreadQuerySource(querySource)) suppressCompactWarning()

  const userDisplayMessage =
    [hookResult.userDisplayMessage, outcome.result.userDisplayMessage]
      .filter(Boolean)
      .join('\n') || undefined
  return { ...outcome.result, userDisplayMessage }
}

/**
 * Summarize the oldest groups, then apply the summary. PreCompact hooks are the
 * caller's responsibility (tryReactiveCompact, /compact's reactive path).
 */
export async function summarizeForReactiveCompact(
  messages: Message[],
  cacheSafeParams: CacheSafeParams,
  options?: {
    customInstructions?: string
    trigger?: 'auto' | 'manual'
    userWaitStartedAt?: number
    querySource?: QuerySource
    initialTokenGap?: number
    precomputedKind?: PrecomputeOutcome['kind']
    precomputedFailureCause?: PrecomputeFailure['cause']
  },
): Promise<ReactiveCompactOutcome> {
  const preCompactTokens = tokenCountWithEstimation(messages)
  const startTime = options?.userWaitStartedAt ?? performance.now()
  const querySource = options?.querySource
  const trigger = options?.trigger ?? 'auto'
  const summary = await summarizeGroupsForReactiveCompact(
    messages,
    cacheSafeParams,
    {
      customInstructions: options?.customInstructions,
      initialTokenGap: options?.initialTokenGap,
    },
  )
  if (!summary.ok) {
    const effortLevel = getSupportedEffortLevel(
      cacheSafeParams.toolUseContext.options.mainLoopModel,
      getEffortValue(cacheSafeParams.toolUseContext),
    )
    logEvent('tengu_reactive_compact_failed', {
      ...(effortLevel && {
        effort_level:
          effortLevel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      querySource: normalizeQuerySourceForTelemetry(
        querySource,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      reason:
        summary.reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      detail: (summary as { detail?: string }).detail?.slice(
        0,
        80,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      trigger:
        trigger as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      preCompactTokens,
      attempts: summary.attempts,
      totalGroups: summary.totalGroups,
      durationMs: Math.round(performance.now() - startTime),
      precomputedKind:
        options?.precomputedKind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      precomputedFailureCause:
        options?.precomputedFailureCause as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    if (summary.reason === 'aborted') {
      logFeatureSad('compact_reactive', `compact_reactive_${summary.reason}`)
    } else {
      logFeatureBad('compact_reactive', `compact_reactive_${summary.reason}`)
    }
    return { ok: false, reason: summary.reason, detail: summary.detail }
  }

  return reactiveCompactOnPromptTooLong({
    compactResult: summary.result,
    messagesToPreserve: summary.result.messagesToPreserve,
    preCompactMessages: messages,
    preCompactTokens,
    startTime,
    cacheSafeParams,
    querySource,
    trigger,
    precomputed: false,
  })
}

/**
 * Apply a summary: build the post-compact result with the boundary (preserved
 * segment annotated), summary, restored attachments, SessionStart and
 * PostCompact hook output.
 */
export async function reactiveCompactOnPromptTooLong(params: {
  compactResult: GroupedSummary
  messagesToPreserve: Message[]
  preCompactMessages: Message[]
  preCompactTokens: number
  startTime: number
  cacheSafeParams: CacheSafeParams
  querySource?: QuerySource
  trigger: 'auto' | 'manual'
  precomputed: boolean
  precomputeTelemetry?: {
    statusAtPTL: PrecomputedSwap['statusAtPTL']
    leadMs: number
    totalMs: number
    borrowed?: boolean
    messagesSinceTokens: number
  }
}): Promise<ReactiveCompactOutcome> {
  const {
    compactResult,
    preCompactMessages,
    preCompactTokens,
    startTime,
    cacheSafeParams,
    querySource,
    trigger,
    precomputed,
    precomputeTelemetry,
  } = params
  const { toolUseContext } = cacheSafeParams
  const isMainThread = isMainThreadQuerySource(querySource)

  // Store the current file state before clearing
  const preCompactReadFileState = cacheToObject(toolUseContext.readFileState)
  toolUseContext.readFileState.clear()
  if (toolUseContext.loadedNestedMemoryPaths) {
    for (const path of Object.keys(toolUseContext.loadedNestedMemoryPaths)) {
      delete toolUseContext.loadedNestedMemoryPaths[path]
    }
  }
  resetMemorySelector(toolUseContext.memorySelector)

  // Reset cache read baseline so the post-compact drop isn't flagged as a break
  if (isPromptCacheBreakDetectionEnabled()) {
    notifyCompaction(querySource ?? 'compact', toolUseContext.agentId)
  }
  if (isMainThread) {
    markPostCompaction()
    reAppendSessionMetadata()
  }

  const lastPreCompactUuid = preCompactMessages.at(-1)?.uuid
  const boundaryMarker = createCompactBoundaryMessage(
    trigger,
    preCompactTokens,
    lastPreCompactUuid,
  )
  boundaryMarker.compactMetadata.durationMs = Math.round(
    performance.now() - startTime,
  )
  if (precomputed) boundaryMarker.compactMetadata.precomputed = true
  const preCompactDiscovered = extractDiscoveredToolNames(preCompactMessages)
  if (preCompactDiscovered.size > 0) {
    boundaryMarker.compactMetadata.preCompactDiscoveredTools = [
      ...preCompactDiscovered,
    ].sort()
  }

  const messagesToKeep = params.messagesToPreserve.map(
    clearPreservedMessageUsage,
  )
  const restored = await createReactivePostCompactAttachments(
    preCompactReadFileState,
    toolUseContext,
    messagesToKeep,
  ).catch(error => {
    logError(error)
    return {
      attachments: [] as AttachmentMessage[],
      hookResults: [] as HookResultMessage[],
    }
  })

  toolUseContext.onCompactEvent?.({
    type: 'compact_progress',
    event: { type: 'hooks_start', hookType: 'post_compact' },
  })
  const postCompactHookResult = await executePostCompactHooks(
    {
      trigger,
      compactSummary: compactResult.summaryText,
    },
    toolUseContext.abortController.signal,
  )

  const annotatedBoundary = annotateBoundaryWithPreservedSegment(
    boundaryMarker,
    compactResult.summaryMessages.at(-1)!.uuid,
    messagesToKeep,
    preCompactMessages,
  )
  const compactionResult: CompactionResult = {
    boundaryMarker: annotatedBoundary,
    summaryMessages: compactResult.summaryMessages,
    messagesToKeep,
    attachments: restored.attachments,
    hookResults: restored.hookResults,
    userDisplayMessage: postCompactHookResult.userDisplayMessage,
    preCompactTokenCount: preCompactTokens,
  }
  const postCompactTokens = roughTokenCountEstimationForMessages(
    buildPostCompactMessages(compactionResult),
  )
  annotatedBoundary.compactMetadata.postTokens = postCompactTokens

  const contextStats = (() => {
    try {
      return tokenStatsToStatsigMetrics(analyzeContext(preCompactMessages))
    } catch (error) {
      logError(error as Error)
      return {}
    }
  })()
  const usage = compactResult.totalUsage
  const inputTokens =
    usage.input_tokens +
    usage.cache_creation_input_tokens +
    usage.cache_read_input_tokens
  const effortLevel = getSupportedEffortLevel(
    toolUseContext.options.mainLoopModel,
    getEffortValue(toolUseContext),
  )
  logFeatureOk('compact_reactive')
  logEvent('tengu_reactive_compact_succeeded', {
    ...(effortLevel && {
      effort_level:
        effortLevel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
    querySource: normalizeQuerySourceForTelemetry(
      querySource,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    attempts: compactResult.attempt,
    groupsPreserved: compactResult.groupsPreserved,
    totalGroups: compactResult.totalGroups,
    forkAssistantMessageCount: compactResult.forkAssistantMessageCount,
    trigger:
      trigger as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    preCompactTokens,
    postCompactTokens,
    restoredAttachmentCount:
      restored.attachments.length + restored.hookResults.length,
    durationMs: Math.round(performance.now() - startTime),
    userWaitMs: Math.round(performance.now() - startTime),
    precomputed,
    precomputeBorrowed: precomputeTelemetry?.borrowed,
    precomputeStatusAtPTL:
      precomputeTelemetry?.statusAtPTL as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    precomputeLeadMs: precomputeTelemetry
      ? Math.round(precomputeTelemetry.leadMs)
      : undefined,
    precomputeTotalMs: precomputeTelemetry
      ? Math.round(precomputeTelemetry.totalMs)
      : undefined,
    // Kept messages beyond those the summary run had preserved
    messagesSincePrecompute: precomputed
      ? messagesToKeep.length - compactResult.messagesToPreserve.length
      : undefined,
    messagesSinceTokens: precomputeTelemetry?.messagesSinceTokens,
    compactionInputTokens: usage.input_tokens,
    compactionOutputTokens: usage.output_tokens,
    compactionCacheReadTokens: usage.cache_read_input_tokens,
    compactionCacheCreationTokens: usage.cache_creation_input_tokens,
    compactionTotalTokens: inputTokens + usage.output_tokens,
    cacheHitRate: inputTokens > 0 ? usage.cache_read_input_tokens / inputTokens : 0,
    ...contextStats,
  })
  return { ok: true, result: compactionResult }
}

/**
 * Zero the usage on preserved assistant messages so post-compact context
 * estimates don't use their pre-compact usage.
 */
function clearPreservedMessageUsage(message: Message): Message {
  if (message.type !== 'assistant') return message
  return {
    ...message,
    message: {
      ...message.message,
      usage: {
        ...message.message.usage,
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  }
}

/** Post-compact attachments and SessionStart hook output for reactive compact. */
async function createReactivePostCompactAttachments(
  preCompactReadFileState: ReturnType<typeof cacheToObject>,
  context: ToolUseContext,
  messagesToKeep: Message[],
): Promise<{
  attachments: AttachmentMessage[]
  hookResults: HookResultMessage[]
}> {
  const [fileAttachments, asyncAgentAttachments] = await Promise.all([
    createPostCompactFileAttachments(
      preCompactReadFileState,
      context,
      POST_COMPACT_MAX_FILES_TO_RESTORE,
      messagesToKeep,
    ),
    createAsyncAgentAttachmentsIfNeeded(context),
  ])
  const agentId = context.agentId
  const planAttachment = createPlanAttachmentIfNeeded(agentId)
  const planModeAttachment = await createPlanModeAttachmentIfNeeded(context)
  const skillAttachment = createSkillAttachmentIfNeeded(agentId)
  // Re-announce only what the preserved segment doesn't already carry
  const deltaAttachments = [
    ...getDeferredToolsDeltaAttachment(
      context.options.tools,
      context.options.mainLoopModel,
      messagesToKeep,
      { callSite: 'reactive_compact' },
    ),
    ...getAgentListingDeltaAttachment(context, messagesToKeep),
    ...getMcpInstructionsDeltaAttachment(
      context.options.mcpClients,
      context.options.tools,
      context.options.mainLoopModel,
      messagesToKeep,
    ),
  ].map(createAttachmentMessage)

  context.onCompactEvent?.({
    type: 'compact_progress',
    event: { type: 'hooks_start', hookType: 'session_start' },
  })
  const hookResults = await processSessionStartHooks('compact', {
    model: context.options.mainLoopModel,
  })

  return {
    attachments: [
      ...fileAttachments,
      ...asyncAgentAttachments,
      ...(planAttachment ? [planAttachment] : []),
      ...(planModeAttachment ? [planModeAttachment] : []),
      ...(skillAttachment ? [skillAttachment] : []),
      ...deltaAttachments,
    ],
    hookResults,
  }
}
