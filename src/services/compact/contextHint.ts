import {
  getThinkingClearLatched,
  setThinkingClearLatched,
} from 'src/bootstrap/state.js'
import { FILE_READ_TOOL_NAME } from '../../tools/FileReadTool/prompt.js'
import { logForDebugging } from 'src/utils/debug.js'
import {
  isPersistError,
  PERSISTED_OUTPUT_CLOSING_TAG,
  PERSISTED_OUTPUT_TAG,
  persistToolResult,
} from '../../utils/toolResultStorage.js'
import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import type { QuerySource } from '../../constants/querySource.js'
import type { AssistantMessage, UserMessage } from '../../types/message.js'
import {
  CONTEXT_HINT_BETA_HEADER,
  getErrorRequestId,
  isContextHintConflictError,
  isContextHintEnabled,
  isContextHintRejectedError,
  isStreamInvalidRequestError,
  isUnknownBetaHeaderError,
  logContextHintBusyFallback,
  logContextHintReject,
  logThinkingClearLatched,
} from '../api/contextHintShared.js'
import { roughTokenCountEstimationForMessages } from '../tokenEstimation.js'
import {
  applyKeepRecentMicrocompact,
  KEEP_RECENT_MC_MIN_TOKENS_SAVED,
  planKeepRecentClear,
  resetMicrocompactState,
} from './microCompact.js'

const HINT_KEEP_RECENT = 5
const EMPTY_CLEARED_IDS = new Set<string>()
const EMPTY_CLEARED_CONTENT = new Map<string, string>()

type APIMessages = (UserMessage | AssistantMessage)[]

export type HintEditsResult = {
  messages: APIMessages
  clearedIds: Set<string>
  clearedContent: Map<string, string>
  applied: {
    thinkingCleared: boolean
    mcApplied: boolean
    mcTokensSaved: number
  }
  preCompactTokenEstimate: number
  postCompactTokenEstimate: number
}

export type HintRejectResult = {
  messages: APIMessages
  clearedIds: Set<string>
  clearedContent: Map<string, string>
  thinkingCleared: boolean
}

// Saves a result being cleared to disk, so the placeholder can point at it
async function persistClearedToolResult(
  content: NonNullable<ToolResultBlockParam['content']>,
  toolUseId: string,
): Promise<string | null> {
  const result = await persistToolResult(content, toolUseId)
  if (isPersistError(result)) return null
  return `${PERSISTED_OUTPUT_TAG}Tool result saved to: ${result.filepath}\n\nUse ${FILE_READ_TOOL_NAME} to view${PERSISTED_OUTPUT_CLOSING_TAG}`
}

export async function applyHintEdits(
  messages: APIMessages,
  querySource: QuerySource,
): Promise<HintEditsResult> {
  const preCompactTokenEstimate = roughTokenCountEstimationForMessages(messages)
  let thinkingCleared = false
  if (getThinkingClearLatched() !== true) {
    setThinkingClearLatched(true)
    thinkingCleared = true
    let thinkingChars = 0
    for (const message of messages) {
      if (
        message.type !== 'assistant' ||
        !Array.isArray(message.message.content)
      ) {
        continue
      }
      for (const block of message.message.content) {
        if (block.type === 'thinking') {
          thinkingChars += block.thinking.length
        } else if (block.type === 'redacted_thinking') {
          thinkingChars += block.data.length
        }
      }
    }
    logThinkingClearLatched('context_hint', Math.round(thinkingChars / 4))
  }
  const microcompactResult = await applyKeepRecentMicrocompact(
    messages,
    querySource,
    { keepRecent: HINT_KEEP_RECENT, persist: persistClearedToolResult },
  )
  if (!microcompactResult) resetMicrocompactState()
  const resultMessages = (
    microcompactResult ? microcompactResult.messages : messages
  ) as APIMessages
  const postCompactTokenEstimate =
    roughTokenCountEstimationForMessages(resultMessages)
  logForDebugging(
    `[CONTEXT_HINT_REJECT] thinkingCleared=${thinkingCleared} mc=${!!microcompactResult} tokensSaved=${microcompactResult?.tokensSaved ?? 0}`,
  )
  return {
    messages: resultMessages,
    clearedIds: microcompactResult?.clearedIds ?? EMPTY_CLEARED_IDS,
    clearedContent:
      microcompactResult?.clearedContent ?? EMPTY_CLEARED_CONTENT,
    applied: {
      thinkingCleared,
      mcApplied: !!microcompactResult,
      mcTokensSaved: microcompactResult?.tokensSaved ?? 0,
    },
    preCompactTokenEstimate,
    postCompactTokenEstimate,
  }
}

export async function handleHintReject(params: {
  messages: APIMessages
  querySource: QuerySource
  requestId: string | undefined
}): Promise<HintRejectResult> {
  const edits = await applyHintEdits(params.messages, params.querySource)
  logContextHintReject({
    requestId: params.requestId,
    preCompactTokenEstimate: edits.preCompactTokenEstimate,
    postCompactTokenEstimate: edits.postCompactTokenEstimate,
    tokensSaved: edits.preCompactTokenEstimate - edits.postCompactTokenEstimate,
    thinkingCleared: edits.applied.thinkingCleared,
    mcApplied: edits.applied.mcApplied,
    mcTokensSaved: edits.applied.mcTokensSaved,
  })
  return {
    messages: edits.messages,
    clearedIds: edits.clearedIds,
    clearedContent: edits.clearedContent,
    thinkingCleared: edits.applied.thinkingCleared,
  }
}

export type ContextHintController = {
  active: boolean
  logThinkingClearLatched: typeof logThinkingClearLatched
  buildRequestParams(messages: APIMessages): {
    betaHeader: string
    body: { context_hint: { enabled: boolean } } | null
  } | null
  onRequestError(
    error: unknown,
    messages: APIMessages,
  ): Promise<HintRejectResult | null>
  classifyStreamError(error: unknown): boolean
  onStreamFallback(
    messages: APIMessages,
    requestId: string | undefined,
  ): Promise<HintRejectResult | null>
  strip(): void
}

export function createContextHintController(params: {
  includeFirstPartyBetas: boolean
  querySource: QuerySource
  is529Error: (error: unknown) => boolean
}): ContextHintController | null {
  if (!params.includeFirstPartyBetas) return null
  if (!params.querySource.startsWith('repl_main_thread')) return null
  const active = isContextHintEnabled()
  let disabled = false
  let requestParamsSent = false
  let streamErrorClassified = false
  return {
    active,
    logThinkingClearLatched,
    buildRequestParams(messages: APIMessages) {
      requestParamsSent = false
      if (!active || disabled) return null
      requestParamsSent = true
      // The beta header goes out either way; the hint itself only when a reject
      // would clear enough tool results
      const hasClearable =
        planKeepRecentClear(messages, HINT_KEEP_RECENT).tokensSaved >=
        KEEP_RECENT_MC_MIN_TOKENS_SAVED
      return {
        betaHeader: CONTEXT_HINT_BETA_HEADER,
        body: hasClearable ? { context_hint: { enabled: true } } : null,
      }
    },
    async onRequestError(
      error: unknown,
      messages: APIMessages,
    ): Promise<HintRejectResult | null> {
      if (!requestParamsSent || disabled) return null
      const requestId = getErrorRequestId(error)
      if (isContextHintRejectedError(error)) {
        disabled = true
        return handleHintReject({
          messages,
          querySource: params.querySource,
          requestId,
        })
      }
      if (isUnknownBetaHeaderError(error)) {
        disabled = true
        logContextHintBusyFallback(requestId, 400)
        return {
          messages,
          clearedIds: EMPTY_CLEARED_IDS,
          clearedContent: EMPTY_CLEARED_CONTENT,
          thinkingCleared: false,
        }
      }
      if (isContextHintConflictError(error)) {
        disabled = true
        logContextHintBusyFallback(requestId, 409)
        return null
      }
      if (params.is529Error(error)) {
        disabled = true
        logContextHintBusyFallback(requestId, 529)
        return null
      }
      return null
    },
    classifyStreamError(error: unknown): boolean {
      streamErrorClassified = false
      if (!requestParamsSent || disabled) return false
      if (!isStreamInvalidRequestError(error)) return false
      streamErrorClassified = true
      return true
    },
    async onStreamFallback(
      messages: APIMessages,
      requestId: string | undefined,
    ): Promise<HintRejectResult | null> {
      const wasStreamError = streamErrorClassified
      disabled = true
      if (!wasStreamError) return null
      return handleHintReject({
        messages,
        querySource: params.querySource,
        requestId,
      })
    },
    strip() {
      disabled = true
    },
  }
}
