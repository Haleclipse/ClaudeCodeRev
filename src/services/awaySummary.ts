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
 * tengu_sedge_lantern, an interactive session, and
 * settings.awaySummaryEnabled !== false.
 */
export function isAwaySummaryEnabled(): boolean {
  const env = process.env.CLAUDE_CODE_ENABLE_AWAY_SUMMARY
  if (isEnvDefinedFalsy(env)) return false
  if (isEnvTruthy(env)) return true
  if (!getFeatureValue_CACHED_MAY_BE_STALE('tengu_sedge_lantern', false)) {
    return false
  }
  if (getIsNonInteractiveSession()) return false
  return getInitialSettings()?.awaySummaryEnabled !== false
}

/**
 * Generates a short session recap for the "while you were away" card.
 * Runs as a single-turn forked agent on the last saved CacheSafeParams, so it
 * shares the main conversation's prompt cache; tools are always denied.
 * Returns null when no CacheSafeParams were saved, on abort, empty output, or
 * error.
 */
export async function generateAwaySummary(
  signal: AbortSignal,
): Promise<string | null> {
  const cacheSafeParams = getLastCacheSafeParams()
  if (!cacheSafeParams) {
    logForDebugging('[awaySummary] no CacheSafeParams saved, skipping')
    return null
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
      return null
    }
    return extractAwaySummaryText(messages) || null
  } catch (err) {
    if (signal.aborted) {
      return null
    }
    logForDebugging(`[awaySummary] generation failed: ${err}`)
    return null
  }
}

/**
 * Text blocks of the non-error assistant messages, joined and trimmed.
 */
function extractAwaySummaryText(messages: Message[]): string {
  return messages
    .flatMap(message =>
      message.type === 'assistant' && !message.isApiErrorMessage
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
