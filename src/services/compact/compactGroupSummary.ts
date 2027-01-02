/**
 * Group-wise summarization for reactive compact: summarize the oldest API
 * rounds and keep the newest ones verbatim, preserving more rounds whenever
 * the summarize request itself is too long.
 */

import {
  hasReplContext,
  isReplModeEnabled,
} from '../../tools/REPLTool/constants.js'
import type { Message, UserMessage } from '../../types/message.js'
import { count } from '../../utils/array.js'
import { COMPACT_MAX_OUTPUT_TOKENS } from '../../utils/context.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage } from '../../utils/errors.js'
import {
  type CacheSafeParams,
  type ForkedAgentResult,
  runForkedAgent,
} from '../../utils/forkedAgent.js'
import { logError } from '../../utils/log.js'
import {
  createUserMessage,
  getAssistantMessageText,
  getLastAssistantMessage,
  getMessagesAfterCompactBoundary,
} from '../../utils/messages.js'
import { getTranscriptPath } from '../../utils/sessionPaths.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import { getDefaultMaxOutputTokensForModel } from '../api/claude.js'
import {
  API_TIMEOUT_ERROR_MESSAGE,
  getPromptTooLongTokenGap,
  isMediaSizeErrorMessage,
  isPromptTooLongMessage,
  startsWithApiErrorPrefix,
} from '../api/errors.js'
import { roughTokenCountEstimationForMessages } from '../tokenEstimation.js'
import {
  createCompactCanUseTool,
  stripImagesFromMessages,
  stripReinjectedAttachments,
} from './compact.js'
import { getForkSummaryText } from './forkSummaryText.js'
import { groupMessagesByApiRound } from './grouping.js'
import { getCompactPrompt, getCompactUserSummaryMessage } from './prompt.js'

type SummarizeResult =
  | {
      ok: true
      summaryText: string
      /** Assistant messages of the fork that are not API errors */
      forkAssistantMessageCount: number
      totalUsage: ForkedAgentResult['totalUsage']
      messages: UserMessage[]
    }
  | {
      ok: false
      reason: 'error'
      detail: string
      /** HTTP status of an API error reply */
      status: number | undefined
      isTimeout: boolean
    }
  | { ok: false; reason: 'aborted' }
  | { ok: false; reason: 'prompt_too_long'; tokenGap: number | undefined }
  | { ok: false; reason: 'media_too_large' }

export type GroupedSummaryFailureReason =
  | 'too_few_groups'
  | 'aborted'
  | 'exhausted'
  | 'error'
  | 'media_unstrippable'

export type GroupedSummaryResult =
  | {
      ok: true
      result: {
        summaryMessages: UserMessage[]
        summaryText: string
        messagesToPreserve: Message[]
        attempt: number
        totalUsage: ForkedAgentResult['totalUsage']
        forkAssistantMessageCount: number
        groupsPreserved: number
        totalGroups: number
      }
    }
  | {
      ok: false
      reason: GroupedSummaryFailureReason
      attempts: number
      totalGroups: number
      detail?: string
      status?: number
      isTimeout?: boolean
    }

type StepPlan = {
  mode: 'gap_unparseable' | 'gap_guided' | 'seeded'
  step: number
}

/** One summarize call over `messages` in a forked agent. */
async function summarizeMessages(
  messages: Message[],
  cacheSafeParams: CacheSafeParams,
  customInstructions: string | undefined,
  stripMedia: boolean,
): Promise<SummarizeResult> {
  const compactPrompt = getCompactPrompt(customInstructions)
  const summaryRequest = createUserMessage({ content: compactPrompt })

  let forkResult: ForkedAgentResult
  try {
    forkResult = await runForkedAgent({
      promptMessages: [summaryRequest],
      cacheSafeParams: {
        ...cacheSafeParams,
        forkContextMessages: stripMedia
          ? stripImagesFromMessages(stripReinjectedAttachments(messages))
          : stripReinjectedAttachments(messages),
      },
      canUseTool: createCompactCanUseTool(),
      querySource: 'compact',
      forkLabel: 'reactive-compact',
      maxTurns: 1,
      maxOutputTokens: Math.min(
        COMPACT_MAX_OUTPUT_TOKENS,
        getDefaultMaxOutputTokensForModel(
          cacheSafeParams.toolUseContext.options.mainLoopModel,
        ),
      ),
      skipTranscript: true,
      skipCacheWrite: true,
    })
  } catch (error) {
    const detail = errorMessage(error)
    if (startsWithApiErrorPrefix(detail)) {
      logForDebugging(`Reactive compact API call failed: ${detail}`, {
        level: 'error',
      })
    } else {
      logError(error)
    }
    return {
      ok: false,
      reason: 'error',
      detail,
      status: undefined,
      isTimeout: false,
    }
  }

  if (cacheSafeParams.toolUseContext.abortController.signal.aborted) {
    return { ok: false, reason: 'aborted' }
  }

  const assistantMsg = getLastAssistantMessage(forkResult.messages)
  if (!assistantMsg) {
    logError(
      new Error(
        `Reactive compact: no assistant message in summarization response (${forkResult.messages.length} messages, types: ${forkResult.messages.map(m => m.type).join(', ')})`,
      ),
    )
    return {
      ok: false,
      reason: 'error',
      detail: 'no assistant message in summarization response',
      status: undefined,
      isTimeout: false,
    }
  }
  if (isPromptTooLongMessage(assistantMsg)) {
    return {
      ok: false,
      reason: 'prompt_too_long',
      tokenGap: getPromptTooLongTokenGap(assistantMsg),
    }
  }
  if (isMediaSizeErrorMessage(assistantMsg)) {
    return { ok: false, reason: 'media_too_large' }
  }
  if (assistantMsg.isApiErrorMessage) {
    const detail = getAssistantMessageText(assistantMsg) ?? 'API error'
    logForDebugging(
      `Reactive compact: summarization returned API error: ${detail}`,
      { level: 'error' },
    )
    return {
      ok: false,
      reason: 'error',
      detail,
      status: assistantMsg.apiErrorStatus,
      isTimeout: detail === API_TIMEOUT_ERROR_MESSAGE,
    }
  }

  const summaryText = getForkSummaryText(forkResult.messages)
  if (!summaryText) {
    logError(
      new Error('Reactive compact: empty summary text in summarization response'),
    )
    return {
      ok: false,
      reason: 'error',
      detail: 'summarization produced empty response',
      status: undefined,
      isTimeout: false,
    }
  }

  const transcriptPath = getTranscriptPath()
  const replStateCleared =
    isReplModeEnabled() &&
    hasReplContext(
      cacheSafeParams.toolUseContext.getReplContexts(),
      cacheSafeParams.toolUseContext.agentId,
    )
  return {
    ok: true,
    summaryText,
    forkAssistantMessageCount: count(
      forkResult.messages,
      m => m.type === 'assistant' && !m.isApiErrorMessage,
    ),
    totalUsage: forkResult.totalUsage,
    messages: [
      createUserMessage({
        content: getCompactUserSummaryMessage(
          summaryText,
          true,
          transcriptPath,
          undefined,
          replStateCleared,
        ),
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
      }),
    ],
  }
}

/**
 * Number of trailing summarize-set groups whose estimated tokens cover the
 * reported gap; halves the set instead when that would leave at most one group.
 */
function stepFromTokenGap(
  groupTokens: number[],
  groupsToSummarize: number,
  tokenGap: number,
): number {
  let tokens = 0
  let groups = 0
  for (let i = groupsToSummarize - 1; i >= 0; i--) {
    tokens += groupTokens[i]!
    groups++
    if (tokens >= tokenGap) break
  }
  if (groups >= groupsToSummarize - 1) {
    return Math.max(1, Math.floor(groupsToSummarize / 2))
  }
  return groups
}

function planStep(
  tokenGap: number | undefined,
  groupTokens: number[],
  groupsToSummarize: number,
): StepPlan {
  if (tokenGap === undefined) {
    return { mode: 'gap_unparseable', step: 1 }
  }
  return {
    mode: 'gap_guided',
    step: stepFromTokenGap(groupTokens, groupsToSummarize, tokenGap),
  }
}

/**
 * Summarize everything after the last compact boundary except the newest
 * API-round groups. Starts by preserving one group, or, given the token gap of
 * a rejected request and more than three groups, as many more as that gap
 * takes; on prompt-too-long, preserves more groups (sized from the token gap)
 * and retries; on a media-size error, retries once with media stripped.
 */
export async function summarizeGroupsForReactiveCompact(
  messages: Message[],
  cacheSafeParams: CacheSafeParams,
  options?: { customInstructions?: string; initialTokenGap?: number },
): Promise<GroupedSummaryResult> {
  const candidates = getMessagesAfterCompactBoundary(messages).filter(
    m => m.type !== 'progress',
  )
  const groups = groupMessagesByApiRound(candidates)
  const totalGroups = groups.length
  if (totalGroups < 2) {
    logForDebugging(
      'Reactive compact: fewer than 2 groups, nothing to compact',
      { level: 'info' },
    )
    return { ok: false, reason: 'too_few_groups', attempts: 0, totalGroups }
  }

  const signal = cacheSafeParams.toolUseContext.abortController.signal
  let groupsPreserved = 1
  let attempt = 0
  let lastStep: (StepPlan & { tokenGap: number | undefined }) | undefined =
    undefined
  let groupTokens: number[] | undefined
  let strippedMedia = false

  if (options?.initialTokenGap !== undefined && totalGroups > 3) {
    groupTokens = groups.map(g => roughTokenCountEstimationForMessages(g))
    // The newest group is preserved in any case
    const uncovered =
      options.initialTokenGap - (groupTokens[totalGroups - 1] ?? 0)
    if (uncovered > 0) {
      const step = stepFromTokenGap(groupTokens, totalGroups - 1, uncovered)
      groupsPreserved = 1 + step
      lastStep = {
        mode: 'seeded',
        step,
        tokenGap: options.initialTokenGap,
      }
    }
  }

  while (groupsPreserved < totalGroups) {
    if (signal.aborted) {
      return { ok: false, reason: 'aborted', attempts: attempt, totalGroups }
    }
    attempt++

    const groupsToSummarize = totalGroups - groupsPreserved
    const summarizeGroups = groups.slice(0, groupsToSummarize)
    const preserveGroups = groups.slice(groupsToSummarize)
    const messagesToSummarize = summarizeGroups.flat()

    if (!messagesToSummarize.some(m => m.type === 'assistant')) {
      logForDebugging(
        'Reactive compact: no assistant messages in summarize set, bailing',
        { level: 'info' },
      )
      return {
        ok: false,
        reason: attempt > 1 ? 'exhausted' : 'too_few_groups',
        attempts: attempt - 1,
        totalGroups,
      }
    }

    logEvent('tengu_reactive_compact_attempt', {
      attempt,
      groupsToSummarize: summarizeGroups.length,
      groupsToPreserve: preserveGroups.length,
      messagesToSummarize: messagesToSummarize.length,
      strippedMedia,
      stepMode:
        lastStep?.mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      stepSize: lastStep?.step,
      tokenGap: lastStep?.tokenGap,
    })

    const summary = await summarizeMessages(
      messagesToSummarize,
      cacheSafeParams,
      options?.customInstructions,
      strippedMedia,
    )
    if (summary.ok) {
      return {
        ok: true,
        result: {
          summaryMessages: summary.messages,
          summaryText: summary.summaryText,
          messagesToPreserve: preserveGroups.flat(),
          attempt,
          totalUsage: summary.totalUsage,
          forkAssistantMessageCount: summary.forkAssistantMessageCount,
          groupsPreserved,
          totalGroups,
        },
      }
    }

    switch (summary.reason) {
      case 'aborted':
        return { ok: false, reason: 'aborted', attempts: attempt, totalGroups }
      case 'error':
        return {
          ok: false,
          reason: 'error',
          attempts: attempt,
          totalGroups,
          detail: summary.detail,
          status: summary.status,
          isTimeout: summary.isTimeout,
        }
      case 'media_too_large':
        if (!strippedMedia) {
          // Retry the same split with media stripped; not counted as an attempt
          strippedMedia = true
          attempt--
          logForDebugging(
            'Reactive compact: summarize hit media-size error, retrying stripped',
            { level: 'info' },
          )
          continue
        }
        return {
          ok: false,
          reason: 'media_unstrippable',
          attempts: attempt,
          totalGroups,
        }
      case 'prompt_too_long':
        break
    }

    groupTokens ??= groups.map(g => roughTokenCountEstimationForMessages(g))
    const step = planStep(summary.tokenGap, groupTokens, groupsToSummarize)
    lastStep = { ...step, tokenGap: summary.tokenGap }
    groupsPreserved += step.step
    logForDebugging(
      `Reactive compact: attempt ${attempt} hit prompt-too-long (gap=${summary.tokenGap ?? '?'} → ${step.mode} step ${step.step}), next preserves ${groupsPreserved}/${totalGroups}`,
      { level: 'info' },
    )
  }

  return { ok: false, reason: 'exhausted', attempts: attempt, totalGroups }
}
