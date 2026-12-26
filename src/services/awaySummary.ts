import { getIsNonInteractiveSession } from '../bootstrap/state.js'
import type { Message } from '../types/message.js'
import { logForDebugging } from '../utils/debug.js'
import { isEnvDefinedFalsy, isEnvTruthy } from '../utils/envUtils.js'
import {
  getLastCacheSafeParams,
  runForkedAgent,
} from '../utils/forkedAgent.js'
import { createUserMessage } from '../utils/messages.js'
import { getInitialSettings } from '../utils/settings/settings.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from './analytics/growthbook.js'

/**
 * Whether the session recap is enabled. CLAUDE_CODE_ENABLE_AWAY_SUMMARY set
 * to a falsy / truthy value decides directly; otherwise requires GrowthBook
 * tengu_sedge_lantern, an interactive session,
 * settings.awaySummaryEnabled !== false, and GrowthBook
 * tengu_sedge_lantern_holdback off.
 */
export function isAwaySummaryEnabled(): boolean {
  const env = process.env.CLAUDE_CODE_ENABLE_AWAY_SUMMARY
  if (isEnvDefinedFalsy(env)) return false
  if (isEnvTruthy(env)) return true
  if (!getFeatureValue_CACHED_MAY_BE_STALE('tengu_sedge_lantern', true)) {
    return false
  }
  if (getIsNonInteractiveSession()) return false
  if (getInitialSettings()?.awaySummaryEnabled === false) return false
  if (
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_sedge_lantern_holdback', false)
  ) {
    return false
  }
  return true
}

export type AwaySummaryResult =
  | { kind: 'ok'; text: string }
  | { kind: 'api-error'; text: string }
  | { kind: 'no-turn' }
  | { kind: 'aborted' }
  | { kind: 'failed' }

/**
 * Generates a short session recap for the "while you were away" card.
 * Runs as a single-turn forked agent on the last saved CacheSafeParams, so it
 * shares the main conversation's prompt cache; tools are always denied.
 * Returns 'no-turn' when no CacheSafeParams were saved, 'api-error' with the
 * error text when the reply holds an API error message, and 'failed' on empty
 * output or error.
 */
export async function generateAwaySummary(
  signal: AbortSignal,
): Promise<AwaySummaryResult> {
  const cacheSafeParams = getLastCacheSafeParams()
  if (!cacheSafeParams) {
    logForDebugging('[awaySummary] no CacheSafeParams saved, skipping')
    return { kind: 'no-turn' }
  }

  const abortController = new AbortController()
  signal.addEventListener('abort', () => abortController.abort(), {
    once: true,
  })

  try {
    const { messages } = await runForkedAgent({
      promptMessages: [createUserMessage({ content: AWAY_SUMMARY_PROMPT })],
      cacheSafeParams,
      overrides: { abortController },
      canUseTool: async () => ({
        behavior: 'deny' as const,
        message: 'Away summary cannot use tools',
        decisionReason: { type: 'other' as const, reason: 'away_summary' },
      }),
      querySource: 'away_summary',
      forkLabel: 'away_summary',
      maxTurns: 1,
      skipCacheWrite: true,
      skipTranscript: true,
    })
    if (signal.aborted) {
      return { kind: 'aborted' }
    }
    const apiError = messages.find(
      message => message.type === 'assistant' && message.isApiErrorMessage,
    )
    if (apiError) {
      return {
        kind: 'api-error',
        text: extractAwaySummaryText([apiError], true),
      }
    }
    const text = extractAwaySummaryText(messages, false)
    return text ? { kind: 'ok', text } : { kind: 'failed' }
  } catch (err) {
    if (signal.aborted) {
      return { kind: 'aborted' }
    }
    logForDebugging(`[awaySummary] generation failed: ${err}`)
    return { kind: 'failed' }
  }
}

/**
 * Text blocks of the assistant messages, joined and trimmed. API error
 * messages are included only when includeApiError is set.
 */
function extractAwaySummaryText(
  messages: Message[],
  includeApiError: boolean,
): string {
  return messages
    .flatMap(message =>
      message.type === 'assistant' &&
      (includeApiError || !message.isApiErrorMessage)
        ? message.message.content
        : [],
    )
    .filter(block => block.type === 'text')
    .map(block => ('text' in block ? block.text : ''))
    .join('')
    .trim()
}

const AWAY_SUMMARY_PROMPT =
  'The user stepped away and is coming back. Recap in under 40 words, 1-2 plain sentences, no markdown. Lead with the overall goal and current task, then the one next action. Skip root-cause narrative, fix internals, secondary to-dos, and em-dash tangents.'
