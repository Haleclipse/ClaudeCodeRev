import { feature } from 'bun:bundle'
import {
  getIsNonInteractiveSession,
  getLastInteractionTime,
  getSdkBetas,
} from '../../bootstrap/state.js'
import type { QuerySource } from '../../constants/querySource.js'
import type { ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import { getContextWindowForModel } from '../../utils/context.js'
import { logForDebugging } from '../../utils/debug.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { validateBoundedIntEnvVar } from '../../utils/envValidation.js'
import { errorMessage, hasExactErrorMessage } from '../../utils/errors.js'
import { formatTokens } from '../../utils/format.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import { logError } from '../../utils/log.js'
import { getCanonicalName } from '../../utils/model/model.js'
import { getConfigSetting } from '../../utils/settings/configSettings.js'
import { tokenCountWithEstimation } from '../../utils/tokens.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { getDefaultMaxOutputTokensForModel } from '../api/claude.js'
import { setLastSummarizedMessageId } from '../SessionMemory/sessionMemoryUtils.js'
import {
  type CompactionResult,
  compactConversation,
  ERROR_MESSAGE_PRECOMPACT_BLOCKED,
  ERROR_MESSAGE_USER_ABORT,
  type RecompactionInfo,
} from './compact.js'
import { runPostCompactCleanup } from './postCompactCleanup.js'
import { isReactiveCompactEnabled } from './reactiveCompact.js'

// Reserve this many tokens for output during compaction
// Based on p99.99 of compact summary output being 17,387 tokens.
const MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000

// Allowed range for a configured auto-compact window
// (settings.autoCompactWindow, CLAUDE_CODE_AUTO_COMPACT_WINDOW)
export const AUTOCOMPACT_WINDOW_MIN = 100_000
export const AUTOCOMPACT_WINDOW_MAX = 1_000_000

// Window that auto uses for a model, keyed by canonical model name, while
// auto-compact is enabled
const DEFAULT_AUTO_COMPACT_WINDOWS: Record<string, number> = {}

/**
 * Parses a user-supplied auto-compact window: "500k", "1m", "200000", or a
 * bare 100–1000 meaning thousands of tokens. "auto" is returned as is.
 * Returns undefined when the value is not a number or falls outside
 * AUTOCOMPACT_WINDOW_MIN..MAX.
 */
export function parseAutoCompactWindow(
  input: string,
): number | 'auto' | undefined {
  const normalized = input.trim().toLowerCase()
  if (normalized === 'auto') {
    return 'auto'
  }
  let tokens: number
  if (normalized.endsWith('m')) {
    tokens = parseFloat(normalized) * 1_000_000
  } else if (normalized.endsWith('k')) {
    tokens = parseFloat(normalized) * 1_000
  } else {
    const parsed = parseInt(normalized, 10)
    tokens = parsed >= 100 && parsed <= 1000 ? parsed * 1_000 : parsed
  }
  if (
    !Number.isFinite(tokens) ||
    tokens < AUTOCOMPACT_WINDOW_MIN ||
    tokens > AUTOCOMPACT_WINDOW_MAX
  ) {
    return undefined
  }
  return Math.round(tokens)
}

/**
 * Whether /autocompact is offered: interactive sessions where
 * tengu_amber_redwood2 is served.
 */
export function isAutoCompactWindowConfigurable(): boolean {
  if (getIsNonInteractiveSession()) return false
  return !!getFeatureValue_CACHED_MAY_BE_STALE('tengu_amber_redwood2', '')
}

// Window served by tengu_amber_redwood2, for Opus 4.7 while auto-compact is
// enabled. Non-interactive sessions don't use it.
export function getServedAutoCompactWindow(
  canonicalModel: string,
): number | undefined {
  if (!isAutoCompactEnabled()) return
  if (getIsNonInteractiveSession()) return
  if (canonicalModel !== 'claude-opus-4-7') return
  const value = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_amber_redwood2',
    '',
  )
  if (!value) return
  const tokens = parseAutoCompactWindow(value)
  return typeof tokens === 'number' ? tokens : undefined
}

export type AutoCompactWindowSource = 'env' | 'settings' | 'auto'

/**
 * Resolves the window auto-compact works against.
 * Precedence: CLAUDE_CODE_AUTO_COMPACT_WINDOW > settings (autoCompactWindow,
 * via AppState) > the served window (getServedAutoCompactWindow) > the
 * model's default window (DEFAULT_AUTO_COMPACT_WINDOWS) > the model's context
 * window; the last three all report source "auto". A configured value is
 * always capped at the model's context window; `configured` keeps the
 * uncapped value so callers can tell the user it was clamped.
 */
export function resolveAutoCompactWindow(
  model: string,
  autoCompactWindow: number | undefined,
): { window: number; configured: number; source: AutoCompactWindowSource } {
  const canonicalModel = getCanonicalName(model)
  const modelWindow = getContextWindowForModel(model, getSdkBetas())
  if (process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) {
    const validated = validateBoundedIntEnvVar(
      'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
      process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
      AUTOCOMPACT_WINDOW_MIN,
      AUTOCOMPACT_WINDOW_MAX,
    )
    if (validated.status !== 'invalid') {
      const configured = Math.max(AUTOCOMPACT_WINDOW_MIN, validated.effective)
      return {
        window: Math.min(modelWindow, configured),
        configured,
        source: 'env',
      }
    }
  }
  if (autoCompactWindow !== undefined) {
    return {
      window: Math.min(modelWindow, autoCompactWindow),
      configured: autoCompactWindow,
      source: 'settings',
    }
  }
  const modelDefault = isAutoCompactEnabled()
    ? DEFAULT_AUTO_COMPACT_WINDOWS[canonicalModel]
    : undefined
  const configured =
    getServedAutoCompactWindow(canonicalModel) ?? modelDefault ?? modelWindow
  return {
    window: Math.min(modelWindow, configured),
    configured,
    source: 'auto',
  }
}

// True when the auto-compact window comes from CLAUDE_CODE_AUTO_COMPACT_WINDOW
// or the autoCompactWindow setting, i.e. the user configured it explicitly.
export function isAutoCompactWindowUserConfigured(
  model: string,
  autoCompactWindow: number | undefined,
): boolean {
  const { source } = resolveAutoCompactWindow(model, autoCompactWindow)
  return source === 'env' || source === 'settings'
}

// Returns the context window size minus the max output tokens for the model.
// The configured auto-compact window is ignored when auto-compact is off.
export function getEffectiveContextWindowSize(
  model: string,
  autoCompactWindow?: number,
): number {
  const reservedTokensForSummary = Math.min(
    getDefaultMaxOutputTokensForModel(model),
    MAX_OUTPUT_TOKENS_FOR_SUMMARY,
  )
  const configuredWindow = isAutoCompactEnabled()
    ? autoCompactWindow
    : undefined
  const { window } = resolveAutoCompactWindow(model, configuredWindow)
  return window - reservedTokensForSummary
}

// The consecutive rapid-refill count of a compaction starting now: one more
// than the tracked count when the previous compact was fewer than
// RAPID_REFILL_TURN_THRESHOLD turns ago, otherwise zero
export function countRapidRefills(
  tracking: AutoCompactTrackingState | undefined,
): number {
  return tracking?.compacted === true &&
    tracking.turnCounter < RAPID_REFILL_TURN_THRESHOLD
    ? (tracking?.consecutiveRapidRefills ?? 0) + 1
    : 0
}

// "Cold" compaction: the user has been away long enough that the prompt
// cache has certainly expired, so there's no cached prefix worth preserving.
function isColdCompactIdle(): boolean {
  return Date.now() - getLastInteractionTime() >= COLD_COMPACT_IDLE_MS
}

export type AutoCompactTrackingState = {
  compacted: boolean
  turnCounter: number
  // Unique ID per turn
  turnId: string
  // Consecutive autocompact failures. Reset on success.
  // Used as a circuit breaker to stop retrying when the context is
  // irrecoverably over the limit (e.g., prompt_too_long).
  consecutiveFailures?: number
  // Consecutive compactions that each followed the previous one within
  // RAPID_REFILL_TURN_THRESHOLD turns (context refills right after compacting).
  consecutiveRapidRefills?: number
}

export const AUTOCOMPACT_BUFFER_TOKENS = 13_000
export const WARNING_THRESHOLD_BUFFER_TOKENS = 20_000
export const ERROR_THRESHOLD_BUFFER_TOKENS = 20_000
export const MANUAL_COMPACT_BUFFER_TOKENS = 3_000

// Stop trying autocompact after this many consecutive failures.
// BQ 2026-03-10: 1,279 sessions had 50+ consecutive failures (up to 3,272)
// in a single session, wasting ~250K API calls/day globally.
const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3

// Rapid-refill breaker: if the context fills back up to the threshold within
// this many turns of the previous compact, MAX_CONSECUTIVE_RAPID_REFILLS times
// in a row, compacting is just burning API calls (something re-adds the bulk
// every turn — usually a huge file read or tool output). Stop and tell the user.
const RAPID_REFILL_TURN_THRESHOLD = 3
export const MAX_CONSECUTIVE_RAPID_REFILLS = 3

export const RAPID_REFILL_BREAKER_MESSAGE = `Autocompact is thrashing: the context refilled to the limit within ${RAPID_REFILL_TURN_THRESHOLD} turns of the previous compact, ${MAX_CONSECUTIVE_RAPID_REFILLS} times in a row. A file being read or a tool output is likely too large for the context window. Try reading in smaller chunks, or use /clear to start fresh.`

// Idle time after which an autocompact is done "cold" (see isColdCompactIdle)
const COLD_COMPACT_IDLE_MS = 90 * 60 * 1000

export function getAutoCompactThreshold(
  model: string,
  autoCompactWindow?: number,
): number {
  const effectiveContextWindow = getEffectiveContextWindowSize(
    model,
    autoCompactWindow,
  )

  const autocompactThreshold =
    effectiveContextWindow - AUTOCOMPACT_BUFFER_TOKENS

  // Override for easier testing of autocompact
  const envPercent = process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
  if (envPercent) {
    const parsed = parseFloat(envPercent)
    if (!isNaN(parsed) && parsed > 0 && parsed <= 100) {
      const percentageThreshold = Math.floor(
        effectiveContextWindow * (parsed / 100),
      )
      return Math.min(percentageThreshold, autocompactThreshold)
    }
  }

  return autocompactThreshold
}

export function calculateTokenWarningState(
  tokenUsage: number,
  model: string,
  autoCompactWindow?: number,
): {
  percentLeft: number
  isAboveWarningThreshold: boolean
  isAboveErrorThreshold: boolean
  isAboveAutoCompactThreshold: boolean
  isAtBlockingLimit: boolean
} {
  const autoCompactEnabled = isAutoCompactEnabled()
  // The configured window only applies while auto-compact is on
  const configuredWindow = autoCompactEnabled ? autoCompactWindow : undefined
  const autoCompactThreshold = getAutoCompactThreshold(model, configuredWindow)
  const threshold = autoCompactEnabled
    ? autoCompactThreshold
    : getEffectiveContextWindowSize(model, configuredWindow)

  const percentLeft = Math.max(
    0,
    Math.round(((threshold - tokenUsage) / threshold) * 100),
  )

  const warningThreshold = threshold - WARNING_THRESHOLD_BUFFER_TOKENS
  const errorThreshold = threshold - ERROR_THRESHOLD_BUFFER_TOKENS

  const isAboveWarningThreshold = tokenUsage >= warningThreshold
  const isAboveErrorThreshold = tokenUsage >= errorThreshold

  const isAboveAutoCompactThreshold =
    autoCompactEnabled && tokenUsage >= autoCompactThreshold

  const actualContextWindow = getEffectiveContextWindowSize(
    model,
    configuredWindow,
  )
  const defaultBlockingLimit =
    actualContextWindow - MANUAL_COMPACT_BUFFER_TOKENS

  // Allow override for testing
  const blockingLimitOverride = process.env.CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE
  const parsedOverride = blockingLimitOverride
    ? parseInt(blockingLimitOverride, 10)
    : NaN
  const blockingLimit =
    !isNaN(parsedOverride) && parsedOverride > 0
      ? parsedOverride
      : defaultBlockingLimit

  const isAtBlockingLimit = tokenUsage >= blockingLimit

  return {
    percentLeft,
    isAboveWarningThreshold,
    isAboveErrorThreshold,
    isAboveAutoCompactThreshold,
    isAtBlockingLimit,
  }
}

export function isAutoCompactEnabled(): boolean {
  if (isEnvTruthy(process.env.DISABLE_COMPACT)) {
    return false
  }
  // Allow disabling just auto-compact (keeps manual /compact working)
  if (isEnvTruthy(process.env.DISABLE_AUTO_COMPACT)) {
    return false
  }
  // Check if user has disabled auto-compact in their settings
  return getConfigSetting('autoCompactEnabled', true).value
}

export async function shouldAutoCompact(
  messages: Message[],
  model: string,
  autoCompactWindow: number | undefined,
  querySource?: QuerySource,
  // Snip removes messages but the surviving assistant's usage still reflects
  // pre-snip context, so tokenCountWithEstimation can't see the savings.
  // Subtract the rough-delta that snip already computed.
  snipTokensFreed = 0,
): Promise<boolean> {
  // Recursion guards. session_memory and compact are forked agents that
  // would deadlock.
  if (querySource === 'session_memory' || querySource === 'compact') {
    return false
  }
  // marble_origami is the ctx-agent — if ITS context blows up and
  // autocompact fires, runPostCompactCleanup calls resetContextCollapse()
  // which destroys the MAIN thread's committed log (module-level state
  // shared across forks). Inside feature() so the string DCEs from
  // external builds (it's in excluded-strings.txt).
  if (feature('CONTEXT_COLLAPSE')) {
    if (querySource === 'marble_origami') {
      return false
    }
  }

  if (!isAutoCompactEnabled()) {
    return false
  }

  // Reactive-only mode: suppress proactive autocompact, let reactive compact
  // catch the API's prompt-too-long.
  if (
    isReactiveCompactEnabled(model) &&
    !isAutoCompactWindowUserConfigured(model, autoCompactWindow)
  ) {
    return false
  }

  // Context-collapse mode: same suppression. Collapse IS the context
  // management system when it's on — the 90% commit / 95% blocking-spawn
  // flow owns the headroom problem. Autocompact firing at effective-13k
  // (~93% of effective) sits right between collapse's commit-start (90%)
  // and blocking (95%), so it would race collapse and usually win, nuking
  // granular context that collapse was about to save. Gating here rather
  // than in isAutoCompactEnabled() keeps reactiveCompact alive as the 413
  // fallback (it consults isAutoCompactEnabled directly) and leaves
  // manual /compact working.
  //
  // Consult isContextCollapseEnabled (not the raw gate) so the
  // CLAUDE_CONTEXT_COLLAPSE env override is honored here too. require()
  // inside the block breaks the init-time cycle (this file exports
  // getEffectiveContextWindowSize which collapse's index imports).
  if (feature('CONTEXT_COLLAPSE')) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { isContextCollapseEnabled } =
      require('../contextCollapse/index.js') as typeof import('../contextCollapse/index.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    if (isContextCollapseEnabled()) {
      return false
    }
  }

  const tokenCount = tokenCountWithEstimation(messages) - snipTokensFreed
  const threshold = getAutoCompactThreshold(model, autoCompactWindow)
  const effectiveWindow = getEffectiveContextWindowSize(
    model,
    autoCompactWindow,
  )

  logForDebugging(
    `autocompact: tokens=${tokenCount} threshold=${threshold} effectiveWindow=${effectiveWindow}${feature('HISTORY_SNIP') && snipTokensFreed > 0 ? ` snipFreed=${snipTokensFreed}` : ''}`,
  )

  const { isAboveAutoCompactThreshold } = calculateTokenWarningState(
    tokenCount,
    model,
    autoCompactWindow,
  )

  return isAboveAutoCompactThreshold
}

export async function autoCompactIfNeeded(
  messages: Message[],
  toolUseContext: ToolUseContext,
  cacheSafeParams: CacheSafeParams,
  querySource?: QuerySource,
  tracking?: AutoCompactTrackingState,
  snipTokensFreed?: number,
): Promise<{
  wasCompacted: boolean
  compactionResult?: CompactionResult
  consecutiveFailures?: number
  consecutiveRapidRefills?: number
  rapidRefillBreakerTripped?: boolean
}> {
  if (isEnvTruthy(process.env.DISABLE_COMPACT)) {
    return { wasCompacted: false }
  }

  // Circuit breaker: stop retrying after N consecutive failures.
  // Without this, sessions where context is irrecoverably over the limit
  // hammer the API with doomed compaction attempts on every turn.
  if (
    tracking?.consecutiveFailures !== undefined &&
    tracking.consecutiveFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES
  ) {
    return { wasCompacted: false }
  }

  const model = toolUseContext.options.mainLoopModel
  const autoCompactWindow = toolUseContext.getAppState().autoCompactWindow
  const shouldCompact = await shouldAutoCompact(
    messages,
    model,
    autoCompactWindow,
    querySource,
    snipTokensFreed,
  )

  if (!shouldCompact) {
    return { wasCompacted: false }
  }

  // Rapid-refill breaker: count this compaction as a refill if the previous
  // one was fewer than RAPID_REFILL_TURN_THRESHOLD turns ago.
  const consecutiveRapidRefills = countRapidRefills(tracking)
  if (consecutiveRapidRefills >= MAX_CONSECUTIVE_RAPID_REFILLS) {
    logForDebugging(
      `autocompact: rapid-refill breaker tripped — ${consecutiveRapidRefills} consecutive refills within <${RAPID_REFILL_TURN_THRESHOLD} turns each (last was ${tracking?.turnCounter} turns)`,
      { level: 'warn' },
    )
    return { wasCompacted: false, rapidRefillBreakerTripped: true }
  }

  const recompactionInfo: RecompactionInfo = {
    isRecompactionInChain: tracking?.compacted === true,
    turnsSincePreviousCompact: tracking?.turnCounter ?? -1,
    previousCompactTurnId: tracking?.turnId,
    autoCompactThreshold: getAutoCompactThreshold(model, autoCompactWindow),
    querySource,
  }

  // After a long idle the prompt cache is gone anyway: compact without the
  // cache-sharing prefix and drop non-essential attachments.
  const stripNonEssential =
    isColdCompactIdle() &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_cold_compact', false)

  notifyServedAutoCompactWindow(toolUseContext, model, autoCompactWindow)

  try {
    const compactionResult = await compactConversation(
      messages,
      toolUseContext,
      cacheSafeParams,
      true, // Suppress user questions for autocompact
      undefined, // No custom instructions for autocompact
      true, // isAutoCompact
      recompactionInfo,
      stripNonEssential,
    )

    // Reset lastSummarizedMessageId since legacy compaction replaces all messages
    // and the old message UUID will no longer exist in the new messages array
    setLastSummarizedMessageId(undefined)
    runPostCompactCleanup(
      querySource,
      toolUseContext.setAppState,
      toolUseContext.resultDedupState,
    )

    return {
      wasCompacted: true,
      compactionResult,
      // Reset failure count on success
      consecutiveFailures: 0,
      consecutiveRapidRefills,
    }
  } catch (error) {
    // A PreCompact hook block is not a failure: no log, no circuit-breaker count
    if (errorMessage(error).startsWith(ERROR_MESSAGE_PRECOMPACT_BLOCKED)) {
      return { wasCompacted: false }
    }
    if (!hasExactErrorMessage(error, ERROR_MESSAGE_USER_ABORT)) {
      logError(error)
    }
    // Increment consecutive failure count for circuit breaker.
    // The caller threads this through compactTracking so the
    // next query loop iteration can skip futile retry attempts.
    const prevFailures = tracking?.consecutiveFailures ?? 0
    const nextFailures = prevFailures + 1
    if (nextFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES) {
      logForDebugging(
        `autocompact: circuit breaker tripped after ${nextFailures} consecutive failures — skipping future attempts this session`,
        { level: 'warn' },
      )
    }
    return { wasCompacted: false, consecutiveFailures: nextFailures }
  }
}

function notifyServedAutoCompactWindow(
  toolUseContext: ToolUseContext,
  model: string,
  autoCompactWindow: number | undefined,
): void {
  const canonicalModel = getCanonicalName(model)
  if (getServedAutoCompactWindow(canonicalModel) === undefined) return
  const { source, configured } = resolveAutoCompactWindow(
    model,
    autoCompactWindow,
  )
  const modelWindow = getContextWindowForModel(model, getSdkBetas())
  if (source !== 'auto' || configured >= modelWindow) return
  toolUseContext.addNotification?.({
    key: 'autocompact-auto-hint',
    text: `compacting at the auto ${formatTokens(configured)} window · configure with /autocompact`,
    priority: 'immediate',
    color: 'suggestion',
    timeoutMs: 12000,
  })
}
