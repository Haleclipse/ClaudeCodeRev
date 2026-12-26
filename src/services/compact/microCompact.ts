import { feature } from 'bun:bundle'
import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import type { QuerySource } from '../../constants/querySource.js'
import type { ToolUseContext } from '../../Tool.js'
import { FILE_EDIT_TOOL_NAME } from '../../tools/FileEditTool/constants.js'
import { FILE_READ_TOOL_NAME } from '../../tools/FileReadTool/prompt.js'
import { FILE_WRITE_TOOL_NAME } from '../../tools/FileWriteTool/prompt.js'
import { GLOB_TOOL_NAME } from '../../tools/GlobTool/prompt.js'
import { GREP_TOOL_NAME } from '../../tools/GrepTool/prompt.js'
import { WEB_FETCH_TOOL_NAME } from '../../tools/WebFetchTool/prompt.js'
import { WEB_SEARCH_TOOL_NAME } from '../../tools/WebSearchTool/prompt.js'
import type { Message } from '../../types/message.js'
import { logForDebugging } from '../../utils/debug.js'
import { getMainLoopModel } from '../../utils/model/model.js'
import { SHELL_TOOL_NAMES } from '../../utils/shell/shellToolUtils.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { logFeatureOk } from '../analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import {
  isPromptCacheBreakDetectionEnabled,
  notifyCacheDeletion,
} from '../api/promptCacheBreakDetection.js'
import { roughTokenCountEstimation } from '../roughTokenEstimation.js'
import {
  clearCompactWarningSuppression,
  suppressCompactWarning,
} from './compactWarningState.js'

const TIME_BASED_MC_CLEARED_MESSAGE = '[Old tool result content cleared]'

// Opening tag of a result that was saved to disk and replaced by its path
const PERSISTED_OUTPUT_PREFIX = '<persisted-output>'

/** Keep-recent clearing only happens when it would save at least this much */
export const KEEP_RECENT_MC_MIN_TOKENS_SAVED = 20_000

const IMAGE_MAX_TOKEN_SIZE = 2000

// Only compact these tools
const COMPACTABLE_TOOLS = new Set<string>([
  FILE_READ_TOOL_NAME,
  ...SHELL_TOOL_NAMES,
  GREP_TOOL_NAME,
  GLOB_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  FILE_EDIT_TOOL_NAME,
  FILE_WRITE_TOOL_NAME,
])

// --- Cached microcompact state (ant-only, gated by feature('CACHED_MICROCOMPACT')) ---

// Lazy-initialized cached MC module and state to avoid importing in external builds.
// The imports and state live inside feature() checks for dead code elimination.
type MicrocompactState = {
  cachedMCModule: typeof import('./cachedMicrocompact.js') | null
  cachedMCState: import('./cachedMicrocompact.js').CachedMCState | null
  pendingCacheEdits: import('./cachedMicrocompact.js').CacheEditsBlock | null
}

function createMicrocompactState(): MicrocompactState {
  return {
    cachedMCModule: null,
    cachedMCState: null,
    pendingCacheEdits: null,
  }
}

const microcompactState = createMicrocompactState()

async function getCachedMCModule(): Promise<
  typeof import('./cachedMicrocompact.js')
> {
  if (!microcompactState.cachedMCModule) {
    microcompactState.cachedMCModule = await import('./cachedMicrocompact.js')
  }
  return microcompactState.cachedMCModule
}

function ensureCachedMCState(): import('./cachedMicrocompact.js').CachedMCState {
  if (!microcompactState.cachedMCState && microcompactState.cachedMCModule) {
    microcompactState.cachedMCState =
      microcompactState.cachedMCModule.createCachedMCState()
  }
  if (!microcompactState.cachedMCState) {
    throw new Error(
      'cachedMCState not initialized — getCachedMCModule() must be called first',
    )
  }
  return microcompactState.cachedMCState
}

/**
 * Get new pending cache edits to be included in the next API request.
 * Returns null if there are no new pending edits.
 * Clears the pending state (caller must pin them after insertion).
 */
export function consumePendingCacheEdits():
  | import('./cachedMicrocompact.js').CacheEditsBlock
  | null {
  const edits = microcompactState.pendingCacheEdits
  microcompactState.pendingCacheEdits = null
  return edits
}

/**
 * Get all previously-pinned cache edits that must be re-sent at their
 * original positions for cache hits.
 */
export function getPinnedCacheEdits(): import('./cachedMicrocompact.js').PinnedCacheEdits[] {
  if (!microcompactState.cachedMCState) {
    return []
  }
  return microcompactState.cachedMCState.pinnedEdits
}

/**
 * Pin a new cache_edits block to a specific user message position.
 * Called after inserting new edits so they are re-sent in subsequent calls.
 */
export function pinCacheEdits(
  userMessageIndex: number,
  block: import('./cachedMicrocompact.js').CacheEditsBlock,
): void {
  if (microcompactState.cachedMCState) {
    microcompactState.cachedMCState.pinnedEdits.push({
      userMessageIndex,
      block,
    })
  }
}

/**
 * Marks all registered tools as sent to the API.
 * Called after a successful API response.
 */
export function markToolsSentToAPIState(): void {
  if (microcompactState.cachedMCState && microcompactState.cachedMCModule) {
    microcompactState.cachedMCModule.markToolsSentToAPI(
      microcompactState.cachedMCState,
    )
  }
}

export function resetMicrocompactState(): void {
  const state = microcompactState
  if (state.cachedMCState && state.cachedMCModule) {
    state.cachedMCModule.resetCachedMCState(state.cachedMCState)
  }
  state.pendingCacheEdits = null
}

// Helper to calculate tool result tokens
function calculateToolResultTokens(block: ToolResultBlockParam): number {
  if (!block.content) {
    return 0
  }

  if (typeof block.content === 'string') {
    return roughTokenCountEstimation(block.content)
  }

  // Array of TextBlockParam | ImageBlockParam | DocumentBlockParam
  return block.content.reduce((sum, item) => {
    if (item.type === 'text') {
      return sum + roughTokenCountEstimation(item.text)
    } else if (item.type === 'image' || item.type === 'document') {
      // Images/documents are approximately 2000 tokens regardless of format
      return sum + IMAGE_MAX_TOKEN_SIZE
    }
    return sum
  }, 0)
}

/**
 * Estimate token count for messages by extracting text content
 * Used for rough token estimation when we don't have accurate API counts
 * Pads estimate by 4/3 to be conservative since we're approximating
 */
export function estimateMessageTokens(messages: Message[]): number {
  let totalTokens = 0

  for (const message of messages) {
    if (message.type !== 'user' && message.type !== 'assistant') {
      continue
    }

    if (!Array.isArray(message.message.content)) {
      continue
    }

    for (const block of message.message.content) {
      if (block.type === 'text') {
        totalTokens += roughTokenCountEstimation(block.text)
      } else if (block.type === 'tool_result') {
        totalTokens += calculateToolResultTokens(block)
      } else if (block.type === 'image' || block.type === 'document') {
        totalTokens += IMAGE_MAX_TOKEN_SIZE
      } else if (block.type === 'thinking') {
        // Match roughTokenCountEstimationForBlock: count only the thinking
        // text, not the JSON wrapper or signature (signature is metadata,
        // not model-tokenized content).
        totalTokens += roughTokenCountEstimation(block.thinking)
      } else if (block.type === 'redacted_thinking') {
        totalTokens += roughTokenCountEstimation(block.data)
      } else if (block.type === 'tool_use') {
        // Match roughTokenCountEstimationForBlock: count name + input,
        // not the JSON wrapper or id field.
        totalTokens += roughTokenCountEstimation(
          block.name + jsonStringify(block.input ?? {}),
        )
      } else {
        // server_tool_use, web_search_tool_result, etc.
        totalTokens += roughTokenCountEstimation(jsonStringify(block))
      }
    }
  }

  // Pad estimate by 4/3 to be conservative since we're approximating
  return Math.ceil(totalTokens * (4 / 3))
}

export type PendingCacheEdits = {
  trigger: 'auto'
  deletedToolIds: string[]
  // Baseline cumulative cache_deleted_input_tokens from the previous API response,
  // used to compute the per-operation delta (the API value is sticky/cumulative)
  baselineCacheDeletedTokens: number
}

export type MicrocompactResult = {
  messages: Message[]
  compactionInfo?: {
    pendingCacheEdits?: PendingCacheEdits
  }
}

/**
 * Walk messages and collect tool_use IDs whose tool name is in
 * COMPACTABLE_TOOLS, in encounter order. Shared by both microcompact paths.
 */
export function collectCompactableToolIds(messages: Message[]): string[] {
  const ids: string[] = []
  for (const message of messages) {
    if (
      message.type === 'assistant' &&
      Array.isArray(message.message.content)
    ) {
      for (const block of message.message.content) {
        if (block.type === 'tool_use' && COMPACTABLE_TOOLS.has(block.name)) {
          ids.push(block.id)
        }
      }
    }
  }
  return ids
}

/** file_path of every Read call whose tool_use ID is in `clearedIds` */
export function collectClearedReadPaths(
  messages: Message[],
  clearedIds: Set<string>,
): string[] {
  const paths: string[] = []
  for (const message of messages) {
    if (
      message.type !== 'assistant' ||
      !Array.isArray(message.message.content)
    ) {
      continue
    }
    for (const block of message.message.content) {
      if (
        block.type === 'tool_use' &&
        block.name === FILE_READ_TOOL_NAME &&
        clearedIds.has(block.id)
      ) {
        const filePath = (block.input as { file_path?: unknown }).file_path
        if (typeof filePath === 'string') paths.push(filePath)
      }
    }
  }
  return paths
}

// Prefix-match because promptCategory.ts sets the querySource to
// 'repl_main_thread:outputStyle:<style>' when a non-default output style
// is active. The bare 'repl_main_thread' is only used for the default style.
// query.ts:350/1451 use the same startsWith pattern; the pre-existing
// cached-MC `=== 'repl_main_thread'` check was a latent bug — users with a
// non-default output style were silently excluded from cached MC.
function isMainThreadSource(querySource: QuerySource | undefined): boolean {
  return !querySource || querySource.startsWith('repl_main_thread')
}

export async function microcompactMessages(
  messages: Message[],
  toolUseContext?: ToolUseContext,
  querySource?: QuerySource,
): Promise<MicrocompactResult> {
  // Clear suppression flag at start of new microcompact attempt
  clearCompactWarningSuppression()

  // Only run cached MC for the main thread to prevent forked agents
  // (agent_summary, prompt_suggestion, etc.) from registering their
  // tool_results in the global cachedMCState, which would cause the main
  // thread to try deleting tools that don't exist in its own conversation.
  if (feature('CACHED_MICROCOMPACT')) {
    const mod = await getCachedMCModule()
    const model = toolUseContext?.options.mainLoopModel ?? getMainLoopModel()
    if (
      mod.isCachedMicrocompactEnabled() &&
      mod.isModelSupportedForCacheEditing(model) &&
      isMainThreadSource(querySource)
    ) {
      return await cachedMicrocompactPath(messages, querySource)
    }
  }

  // Legacy microcompact path removed — tengu_cache_plum_violet is always true.
  // For contexts where cached microcompact is not available (external builds,
  // non-ant users, unsupported models, sub-agents), no compaction happens here;
  // autocompact handles context pressure instead.
  return { messages }
}

/**
 * Cached microcompact path - uses cache editing API to remove tool results
 * without invalidating the cached prefix.
 *
 * Key differences from regular microcompact:
 * - Does NOT modify local message content (cache_reference and cache_edits are added at API layer)
 * - Uses count-based trigger/keep thresholds from GrowthBook config
 * - Takes precedence over regular microcompact (no disk persistence)
 * - Tracks tool results and queues cache edits for the API layer
 */
async function cachedMicrocompactPath(
  messages: Message[],
  querySource: QuerySource | undefined,
): Promise<MicrocompactResult> {
  const mod = await getCachedMCModule()
  const state = ensureCachedMCState()
  const config = mod.getCachedMCConfig()

  const compactableToolIds = new Set(collectCompactableToolIds(messages))
  // Second pass: register tool results grouped by user message
  for (const message of messages) {
    if (message.type === 'user' && Array.isArray(message.message.content)) {
      const groupIds: string[] = []
      for (const block of message.message.content) {
        if (
          block.type === 'tool_result' &&
          compactableToolIds.has(block.tool_use_id) &&
          !state.registeredTools.has(block.tool_use_id)
        ) {
          mod.registerToolResult(state, block.tool_use_id)
          groupIds.push(block.tool_use_id)
        }
      }
      mod.registerToolMessage(state, groupIds)
    }
  }

  const toolsToDelete = mod.getToolResultsToDelete(state)

  if (toolsToDelete.length > 0) {
    // Create and queue the cache_edits block for the API layer
    const cacheEdits = mod.createCacheEditsBlock(state, toolsToDelete)
    if (cacheEdits) {
      microcompactState.pendingCacheEdits = cacheEdits
    }

    logForDebugging(
      `Cached MC deleting ${toolsToDelete.length} tool(s): ${toolsToDelete.join(', ')}`,
    )

    // Log the event
    logEvent('tengu_cached_microcompact', {
      toolsDeleted: toolsToDelete.length,
      deletedToolIds: toolsToDelete.join(
        ',',
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      activeToolCount: state.toolOrder.length - state.deletedRefs.size,
      triggerType:
        'auto' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      threshold: config.triggerThreshold,
      keepRecent: config.keepRecent,
    })

    // Suppress warning after successful compaction
    suppressCompactWarning()

    // Notify cache break detection that cache reads will legitimately drop
    if (feature('PROMPT_CACHE_BREAK_DETECTION')) {
      // Pass the actual querySource — isMainThreadSource now prefix-matches
      // so output-style variants enter here, and getTrackingKey keys on the
      // full source string, not the 'repl_main_thread' prefix.
      notifyCacheDeletion(querySource ?? 'repl_main_thread')
    }

    // Return messages unchanged - cache_reference and cache_edits are added at API layer
    // Boundary message is deferred until after API response so we can use
    // actual cache_deleted_input_tokens from the API instead of client-side estimates
    // Capture the baseline cumulative cache_deleted_input_tokens from the last
    // assistant message so we can compute a per-operation delta after the API call
    const lastAsst = messages.findLast(m => m.type === 'assistant')
    const baseline =
      lastAsst?.type === 'assistant'
        ? ((
            lastAsst.message.usage as unknown as Record<
              string,
              number | undefined
            >
          )?.cache_deleted_input_tokens ?? 0)
        : 0

    return {
      messages,
      compactionInfo: {
        pendingCacheEdits: {
          trigger: 'auto',
          deletedToolIds: toolsToDelete,
          baselineCacheDeletedTokens: baseline,
        },
      },
    }
  }

  // No compaction needed, return messages unchanged
  return { messages }
}

function isAlreadyCleared(content: ToolResultBlockParam['content']): boolean {
  return (
    typeof content === 'string' &&
    (content === TIME_BASED_MC_CLEARED_MESSAGE ||
      content.startsWith(PERSISTED_OUTPUT_PREFIX))
  )
}

/**
 * Work out what keeping only the `keepRecent` latest compactable results would
 * clear: the results not cleared yet, and the tokens they hold.
 */
export function planKeepRecentClear(
  messages: Message[],
  keepRecent: number,
): {
  clearSet: Set<string>
  keepSet: Set<string>
  tokensSaved: number
  candidates: ToolResultBlockParam[]
} {
  const compactableIds = collectCompactableToolIds(messages)
  const keepCount = Math.max(1, keepRecent)
  const keepSet = new Set(compactableIds.slice(-keepCount))
  const clearSet = new Set(compactableIds.filter(id => !keepSet.has(id)))
  let tokensSaved = 0
  const candidates: ToolResultBlockParam[] = []
  if (clearSet.size > 0) {
    for (const message of messages) {
      if (message.type !== 'user' || !Array.isArray(message.message.content)) {
        continue
      }
      for (const block of message.message.content) {
        if (
          block.type === 'tool_result' &&
          clearSet.has(block.tool_use_id) &&
          !isAlreadyCleared(block.content)
        ) {
          tokensSaved += calculateToolResultTokens(block)
          candidates.push(block)
        }
      }
    }
  }
  return { clearSet, keepSet, tokensSaved, candidates }
}

export function applyClearedToolResults(
  messages: Message[],
  clearedIds: Set<string>,
  clearedContent?: Map<string, string>,
): Message[] {
  if (clearedIds.size === 0) return [...messages]
  return messages.map(message => {
    if (message.type !== 'user' || !Array.isArray(message.message.content)) {
      return message
    }
    let touched = false
    const newContent = message.message.content.map(block => {
      if (block.type !== 'tool_result' || !clearedIds.has(block.tool_use_id)) {
        return block
      }
      const replacement =
        clearedContent?.get(block.tool_use_id) ?? TIME_BASED_MC_CLEARED_MESSAGE
      if (block.content === replacement) return block
      touched = true
      return { ...block, content: replacement }
    })
    return touched
      ? { ...message, message: { ...message.message, content: newContent } }
      : message
  })
}

export async function applyKeepRecentMicrocompact(
  messages: Message[],
  querySource: QuerySource | undefined,
  options: {
    keepRecent: number
    /** Returns the replacement for a saved result, or null if it wasn't saved */
    persist?: (
      content: NonNullable<ToolResultBlockParam['content']>,
      toolUseId: string,
    ) => Promise<string | null>
  },
): Promise<{
  messages: Message[]
  tokensSaved: number
  clearedIds: Set<string>
  clearedContent: Map<string, string>
} | null> {
  const { keepSet, tokensSaved, candidates } = planKeepRecentClear(
    messages,
    options.keepRecent,
  )
  if (tokensSaved < KEEP_RECENT_MC_MIN_TOKENS_SAVED) return null
  const clearedIds = new Set(candidates.map(block => block.tool_use_id))
  const clearedContent = new Map<string, string>()
  for (const block of candidates) {
    const persisted = block.content
      ? await options.persist?.(block.content, block.tool_use_id)
      : null
    clearedContent.set(
      block.tool_use_id,
      persisted ?? TIME_BASED_MC_CLEARED_MESSAGE,
    )
  }
  const result = applyClearedToolResults(messages, clearedIds, clearedContent)
  logEvent('tengu_time_based_microcompact', {
    toolsCleared: clearedIds.size,
    toolsKept: keepSet.size,
    keepRecent: options.keepRecent,
    tokensSaved,
    trigger:
      'context_hint' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  logFeatureOk('compact_micro_keep_recent')
  logForDebugging(
    `[KEEP-RECENT MC] context_hint trigger, cleared ${clearedIds.size} tool results (~${tokensSaved} tokens), kept last ${keepSet.size}`,
  )
  suppressCompactWarning()
  resetMicrocompactState()
  if (
    feature('PROMPT_CACHE_BREAK_DETECTION') &&
    isPromptCacheBreakDetectionEnabled() &&
    querySource
  ) {
    notifyCacheDeletion(querySource)
  }
  return { messages: result, tokensSaved, clearedIds, clearedContent }
}
