import { randomUUID } from 'crypto'
import { z } from 'zod/v4'
import { getSessionId } from '../bootstrap/state.js'
// Side-effect import; no visible usage in this build.
import '../bridge/replBridgeHandle.js'
import type { StdoutMessage } from '../entrypoints/sdk/controlTypes.js'
import type { Message } from '../types/message.js'
import { logForDebugging } from '../utils/debug.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { errorMessage } from '../utils/errors.js'
import {
  type CacheSafeParams,
  getLastCacheSafeParams,
  runForkedAgent,
} from '../utils/forkedAgent.js'
import { lazySchema } from '../utils/lazySchema.js'
import { logError } from '../utils/log.js'
import { createUserMessage } from '../utils/messages.js'
import type {
  RequiresActionDetails,
  SessionState,
} from '../utils/sessionState.js'
import { jsonParse } from '../utils/slowOperations.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from './analytics/growthbook.js'

/**
 * Post-turn summary for remote sessions: a title, a blocked/review-ready
 * status and the action the user should take, written by a forked agent that
 * shares the conversation's prompt cache.
 */

function isPostTurnSummaryEnabled(): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)) {
    return getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_ccr_post_turn_summary',
      false,
    )
  }
  return false
}

// The last summary, so that the title stays stable across turns.
let lastSummary: PostTurnSummary | null = null

const postTurnSummarySchema = lazySchema(() =>
  z.object({
    status_category: z.enum(['blocked', 'completed', 'review_ready']),
    status_detail: z.string(),
    title: z.string(),
    needs_action: z.string(),
  }),
)

type PostTurnSummary = z.infer<ReturnType<typeof postTurnSummarySchema>>

type BlockedHint = Pick<
  RequiresActionDetails,
  'tool_name' | 'action_description'
>

const MAX_NUDGES = 2
const POST_TURN_DELAY_MS = 2000

// Only the newest generation is wanted.
let currentGeneration: AbortController | null = null

let cacheSafeParamsProvider: (() => Promise<CacheSafeParams>) | null = null

/**
 * Restore the previous summary from the session metadata. Metadata that no
 * longer matches the schema still contributes its title.
 */
export function restorePostTurnSummary(value: unknown): void {
  if (!value || typeof value !== 'object') return
  const parsed = postTurnSummarySchema().safeParse(value)
  if (parsed.success) {
    lastSummary = parsed.data
  } else {
    const partial = value as Record<string, unknown>
    if (typeof partial.title === 'string') {
      lastSummary = {
        status_category: 'review_ready',
        status_detail: '',
        title: partial.title,
        needs_action: '',
      }
    }
  }
}

function buildPostTurnSummaryPrompt(
  previous: PostTurnSummary | null,
  blockedHint?: BlockedHint,
): string {
  const previousTitle =
    previous && previous.title
      ? `
Previous title: "${previous.title}"
Return this title VERBATIM unless the session's focus has shifted to different work.
`
      : ''
  const pendingPermission = blockedHint
    ? `
The session is parked on a permission prompt — Claude attempted ${blockedHint.tool_name} (${blockedHint.action_description}) and is waiting for the user's decision. The tool call and Claude's intent are visible in the conversation above as the most recent tool_use block. Explain what Claude is trying to accomplish with this call — not just that it's waiting.
`
    : ''
  return `<system-reminder>
You are now producing a post-turn summary for this Claude Code session. Read the conversation that just happened and produce an overview that helps the user triage which of their many sessions need attention, and in what order.
${previousTitle}${pendingPermission}
IMPORTANT:
- You have NO tools available — do not attempt to call any tool
- This is a one-off response — there will be no follow-up turns
- Respond with ONLY a JSON object on a single line, nothing else (no code fences, no prose)

The JSON must have exactly these fields:
{"status_category":"blocked|review_ready","status_detail":"...","title":"...","needs_action":"..."}

Formatting: all fields except title accept markdown. Use \`backticks\` for file names, function names, and shell commands. Use [text](url) for PRs and documents. Keep title plain text.

Frame fields in terms of user-visible behavior. Describe what the user will observe, what now works differently, or what broke or got fixed. Don't over-index on implementation details or specific lines of code unless the user is in the weeds with you — this summary is intentionally high-level. Good: "Login no longer loops on expired tokens", "Settings now sync across restarts".

status_category — pick one based on who unblocks the session next:
- blocked: Claude hit genuine ambiguity or a missing piece it can't route around — conflicting requirements, an unanswerable design question, context only the user has. NOT for awaiting review or normal handoffs: if Claude produced a deliverable and is waiting for eyes, use review_ready. Blocked indicates that a session is stuck, not waiting further direction or general review.
- review_ready: Claude produced something the user should look at — a PR, a plan, a diff, a document, a pushed branch, or a conversational answer. This is the default end state; the user (not this classifier) decides when work is "done".

status_detail — A 5-12 word blurb, scannable in an inbox row. Present tense, concrete, names the subject AND the cause in one breath — "Blocked on retry logic merge: three call sites conflict", "PR #1234 ready: tests green, auth code needs review". The reader should know both WHAT state the conversation is currently in, and WHY without opening the session. Present tense, concrete.

title — a short (3-6 words) title shown to the user in a list of all of their sessions. This title should be specific and actionable for the user to distinguish between other streams of work. Name the feature or bug being worked on, not the activity. Ex: "Fix infinite login redirect on /code". Keep this stable — only change this from your previously generated title if the session's focus has shifted. Write as a noun phrase or imperative, no subject.

needs_action — A 5-12 word blurb, scannable in an inbox row. Present tense, concrete, names the subject AND the cause in one breath — "Blocked on retry logic merge: three call sites conflict", "PR #1234 ready: tests green, auth code needs review". The reader should know both WHAT state the conversation is currently in, and WHY without opening the session. Present tense, concrete. Only populate this if the user has an action they should do. Empty string if nothing required.

Respond now with ONLY the JSON object:
</system-reminder>`
}

function getAssistantText(messages: Message[]): string {
  return messages
    .flatMap(message =>
      message.type === 'assistant' ? message.message.content : [],
    )
    .filter(block => block.type === 'text')
    .map(block => ('text' in block ? block.text : ''))
    .join('')
    .trim()
}

/** The parsed summary, or the reason the reply was rejected. */
function parsePostTurnSummary(reply: string): PostTurnSummary | string {
  const json = reply
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  try {
    const parsed = postTurnSummarySchema().safeParse(jsonParse(json))
    if (parsed.success) {
      if (parsed.data.status_category === 'completed') {
        parsed.data.status_category = 'review_ready'
      }
      return parsed.data
    }
    return `schema validation failed: ${parsed.error.message}`
  } catch (error) {
    return `JSON.parse failed: ${errorMessage(error)}`
  }
}

/**
 * Register how to build the cache-safe params for a summary generated while a
 * turn is still waiting on the user.
 */
export function setPostTurnCacheSafeParamsProvider(
  provider: () => Promise<CacheSafeParams>,
): void {
  cacheSafeParamsProvider = provider
}

async function requestPostTurnSummary(
  cacheSafeParams: CacheSafeParams,
  signal: AbortSignal,
  options?: { skipDelay?: boolean; blockedHint?: BlockedHint },
): Promise<PostTurnSummary | null> {
  if (!options?.skipDelay) {
    await new Promise(resolve =>
      setTimeout(resolve, POST_TURN_DELAY_MS).unref(),
    )
  }
  if (signal.aborted) return null

  const promptMessages: Message[] = [
    createUserMessage({
      content: buildPostTurnSummaryPrompt(lastSummary, options?.blockedHint),
    }),
  ]
  const abortController = new AbortController()
  signal.addEventListener('abort', () => abortController.abort(), {
    once: true,
  })

  for (let attempt = 0; attempt <= MAX_NUDGES; attempt++) {
    const { messages } = await runForkedAgent({
      promptMessages,
      cacheSafeParams,
      overrides: { abortController },
      canUseTool: async () => ({
        behavior: 'deny' as const,
        message: 'Post-turn summary cannot use tools',
        decisionReason: {
          type: 'other' as const,
          reason: 'post_turn_summary',
        },
      }),
      querySource: 'post_turn_summary',
      forkLabel: 'post_turn_summary',
      maxTurns: 1,
      skipCacheWrite: true,
      skipTranscript: true,
    })
    if (signal.aborted) return null

    const reply = getAssistantText(messages)
    if (!reply) {
      logForDebugging('[post-turn-summary] empty response, giving up')
      return null
    }
    const result = parsePostTurnSummary(reply)
    if (typeof result !== 'string') return result

    promptMessages.push(
      ...messages.filter(message => message.type === 'assistant'),
      createUserMessage({
        content: `Your response was not valid: ${result}. Respond with ONLY the JSON object on a single line, no code fences or prose.`,
      }),
    )
  }
  logForDebugging(`[post-turn-summary] gave up after ${MAX_NUDGES} nudges`)
  return null
}

/**
 * Summarize a session that just stopped on a permission prompt. Only the
 * session metadata is updated.
 */
export function generateBlockedSummary(
  details: RequiresActionDetails,
  sessionState?: SessionState,
): void {
  if (!isPostTurnSummaryEnabled()) return
  if (!cacheSafeParamsProvider) return
  const provider = cacheSafeParamsProvider
  currentGeneration?.abort()
  currentGeneration = new AbortController()
  const signal = currentGeneration.signal

  void (async () => {
    const start = Date.now()
    try {
      const cacheSafeParams = await provider()
      if (signal.aborted) return
      const summary = await requestPostTurnSummary(cacheSafeParams, signal, {
        skipDelay: true,
        blockedHint: {
          tool_name: details.tool_name,
          action_description: details.action_description,
        },
      })
      if (!summary || signal.aborted) return
      lastSummary = summary
      sessionState?.notifyMetadataChanged({ post_turn_summary: summary })
      logForDebugging(
        `[post-turn-summary] blocked: ${summary.status_category} "${summary.status_detail}" (${Date.now() - start}ms)`,
      )
    } catch (error) {
      if (signal.aborted) return
      logForDebugging(
        `[post-turn-summary] blocked failed: ${errorMessage(error)}`,
      )
      logError(error)
    }
  })()
}

/**
 * Summarize the turn that just ended, in the background: emit a
 * `post_turn_summary` system message and record it in the session metadata.
 */
export function generatePostTurnSummary(
  messages: Message[],
  emit: (message: StdoutMessage) => void | Promise<void>,
  sessionState?: SessionState,
): void {
  if (!isPostTurnSummaryEnabled()) return
  const lastAssistant = messages
    .filter(message => message.type === 'assistant')
    .at(-1)
  if (!lastAssistant) return
  const cacheSafeParams = getLastCacheSafeParams()
  if (!cacheSafeParams) {
    logForDebugging('[post-turn-summary] no CacheSafeParams saved, skipping')
    return
  }
  currentGeneration?.abort()
  currentGeneration = new AbortController()
  const signal = currentGeneration.signal

  void (async () => {
    const start = Date.now()
    try {
      const summary = await requestPostTurnSummary(cacheSafeParams, signal)
      if (!summary || signal.aborted) return
      await emit({
        type: 'system',
        subtype: 'post_turn_summary',
        summarizes_uuid: lastAssistant.uuid,
        status_category: summary.status_category,
        status_detail: summary.status_detail,
        title: summary.title,
        needs_action: summary.needs_action,
        uuid: randomUUID(),
        session_id: getSessionId(),
      } as unknown as StdoutMessage)
      lastSummary = summary
      sessionState?.notifyMetadataChanged({ post_turn_summary: summary })
      logForDebugging(
        `[post-turn-summary] ${summary.status_category} "${summary.status_detail}" (${Date.now() - start}ms)`,
      )
    } catch (error) {
      if (signal.aborted) return
      logForDebugging(`[post-turn-summary] failed: ${errorMessage(error)}`)
      logError(error)
    }
  })()
}
