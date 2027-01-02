import { feature } from 'bun:bundle'
import {
  getIsNonInteractiveSession,
  getSdkBetas,
} from '../../bootstrap/state.js'
import type { QuerySource } from '../../constants/querySource.js'
import type { ToolNotification, ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import { getContextWindowForModel } from '../../utils/context.js'
import { logForDebugging } from '../../utils/debug.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { validateBoundedIntEnvVar } from '../../utils/envValidation.js'
import { errorMessage, hasExactErrorMessage } from '../../utils/errors.js'
import { formatTokens } from '../../utils/format.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import { logError } from '../../utils/log.js'
import {
  bytesPerTokenForModel,
  getCanonicalName,
} from '../../utils/model/model.js'
import { getConfigSetting } from '../../utils/settings/configSettings.js'
import { Stream } from '../../utils/stream.js'
import { tokenCountWithEstimation } from '../../utils/tokens.js'
import { logFeatureSad } from '../analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { logEvent } from '../analytics/index.js'
import { getDefaultMaxOutputTokensForModel } from '../api/claude.js'
import { startsWithApiErrorPrefix } from '../api/errors.js'
import type { CompactEvent } from '../api/loopEvents.js'
import {
  type CompactionResult,
  compactConversation,
  ERROR_MESSAGE_INCOMPLETE_RESPONSE,
  ERROR_MESSAGE_PRECOMPACT_BLOCKED,
  ERROR_MESSAGE_PROMPT_TOO_LONG,
  ERROR_MESSAGE_USER_ABORT,
  type RecompactionInfo,
} from './compact.js'
import { runPostCompactCleanup } from './postCompactCleanup.js'
import {
  type ContextPressure,
  type ContextPressureConfig,
  DEFAULT_PRECOMPUTE_BUFFER_FRACTION,
  getAutoCompactThreshold,
  getContextPressure,
  getReactivePrecomputeThreshold,
} from './pressure.js'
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

// The model's own context window minus the summary reserve, whatever window
// auto-compact is configured with. The blocking limit is measured against it.
function getModelBlockingWindow(model: string): number {
  const reservedTokensForSummary = Math.min(
    getDefaultMaxOutputTokensForModel(model),
    MAX_OUTPUT_TOKENS_FOR_SUMMARY,
  )
  return (
    getContextWindowForModel(model, getSdkBetas()) - reservedTokensForSummary
  )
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

// Whether to compact "cold" (without the cache-sharing prefix). Off unless
// CLAUDE_CODE_COLD_COMPACT is set to a truthy value.
export function shouldColdCompact(): boolean {
  return isEnvTruthy(process.env.CLAUDE_CODE_COLD_COMPACT)
}

// The share of the window reactive precompute keeps free (GrowthBook
// tengu_amber_rokovoko); the default unless the value is in [0, 1)
function getPrecomputeBufferFraction(): number {
  const value = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_amber_rokovoko',
    DEFAULT_PRECOMPUTE_BUFFER_FRACTION,
  )
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value < 1
    ? value
    : DEFAULT_PRECOMPUTE_BUFFER_FRACTION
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

function getContextPressureConfig(): ContextPressureConfig {
  const pctOverride = process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
  const blockingOverride = process.env.CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE
  return {
    enabled: isAutoCompactEnabled(),
    precomputeBufferFraction: getPrecomputeBufferFraction(),
    testPctOverride: pctOverride ? parseFloat(pctOverride) : undefined,
    testBlockingOverride: blockingOverride
      ? parseInt(blockingOverride, 10)
      : undefined,
  }
}

export function getAutoCompactThresholdForModel(
  model: string,
  autoCompactWindow?: number,
): number {
  return getAutoCompactThreshold(
    getEffectiveContextWindowSize(model, autoCompactWindow),
    getContextPressureConfig(),
  )
}

export function getContextPressureForModel(
  tokenUsage: number,
  model: string,
  autoCompactWindow?: number,
): ContextPressure {
  const config = getContextPressureConfig()
  // The configured window only applies while auto-compact is on
  const configuredWindow = config.enabled ? autoCompactWindow : undefined
  return getContextPressure(
    tokenUsage,
    getEffectiveContextWindowSize(model, configuredWindow),
    config,
    getModelBlockingWindow(model),
  )
}

// Whether the usage has reached where a summary should be precomputed: earlier
// than auto-compact itself in reactive mode, unless the window was configured
export function hasReachedPrecomputeThreshold(
  tokenUsage: number,
  model: string,
  autoCompactWindow?: number,
): boolean {
  const config = getContextPressureConfig()
  // The configured window only applies while auto-compact is on
  const configuredWindow = config.enabled ? autoCompactWindow : undefined
  const effectiveWindow = getEffectiveContextWindowSize(model, configuredWindow)
  const isReactive =
    isReactiveCompactEnabled(model) &&
    !isAutoCompactWindowUserConfigured(model, autoCompactWindow)
  const threshold = isReactive
    ? getReactivePrecomputeThreshold(effectiveWindow, config)
    : getAutoCompactThreshold(effectiveWindow, config)
  return tokenUsage >= threshold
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
  // Recursion guard. compact is a forked agent that would deadlock.
  if (querySource === 'compact') {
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

  const tokenCount =
    tokenCountWithEstimation(messages, bytesPerTokenForModel(model)) -
    snipTokensFreed
  const pressure = getContextPressureForModel(
    tokenCount,
    model,
    autoCompactWindow,
  )

  logForDebugging(
    `autocompact: tokens=${tokenCount} level=${pressure.level} effectiveWindow=${getEffectiveContextWindowSize(model, autoCompactWindow)}${feature('HISTORY_SNIP') && snipTokensFreed > 0 ? ` snipFreed=${snipTokensFreed}` : ''}`,
  )

  return pressure.level === 'compact' || pressure.level === 'blocked'
}

export async function* autoCompactIfNeeded(
  messages: Message[],
  toolUseContext: ToolUseContext,
  cacheSafeParams: CacheSafeParams,
  querySource?: QuerySource,
  tracking?: AutoCompactTrackingState,
  snipTokensFreed?: number,
): AsyncGenerator<
  CompactEvent | ToolNotification,
  {
    wasCompacted: boolean
    compactionResult?: CompactionResult
    consecutiveFailures?: number
    consecutiveRapidRefills?: number
    rapidRefillBreakerTripped?: boolean
  }
> {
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
  const autoCompactWindow = toolUseContext.options.autoCompactWindow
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
    logFeatureSad('compact_auto', 'compact_auto_rapid_refill_breaker')
    return { wasCompacted: false, rapidRefillBreakerTripped: true }
  }

  const recompactionInfo: RecompactionInfo = {
    isRecompactionInChain: tracking?.compacted === true,
    turnsSincePreviousCompact: tracking?.turnCounter ?? -1,
    previousCompactTurnId: tracking?.turnId,
    autoCompactThreshold: getAutoCompactThresholdForModel(
      model,
      autoCompactWindow,
    ),
    querySource,
  }

  // Cold compaction (CLAUDE_CODE_COLD_COMPACT): compact without the
  // cache-sharing prefix and drop non-essential attachments.
  const stripNonEssential = shouldColdCompact()

  const hintText = getAutoCompactWindowHint(model, autoCompactWindow)

  try {
    const compactionResult = yield* yieldCompactEvents(
      context =>
        compactConversation(
          messages,
          context,
          cacheSafeParams,
          true, // Suppress user questions for autocompact
          undefined, // No custom instructions for autocompact
          true, // isAutoCompact
          recompactionInfo,
          stripNonEssential,
          hintText,
        ),
      toolUseContext,
    )

    runPostCompactCleanup(
      querySource,
      toolUseContext.setAppState,
      toolUseContext.agentId,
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
      // API failures a compaction can expect are debug logs, not errors
      if (
        startsWithApiErrorPrefix(errorMessage(error)) ||
        hasExactErrorMessage(error, ERROR_MESSAGE_PROMPT_TOO_LONG) ||
        hasExactErrorMessage(error, ERROR_MESSAGE_INCOMPLETE_RESPONSE)
      ) {
        logForDebugging(`autocompact failed: ${errorMessage(error)}`, {
          level: 'error',
        })
      } else {
        logError(error)
      }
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
      logEvent('tengu_auto_compact_circuit_breaker', {
        consecutiveFailures: nextFailures,
      })
    }
    return { wasCompacted: false, consecutiveFailures: nextFailures }
  }
}

// The spinner line for a compaction at a served auto window smaller than the
// model's context window; null otherwise
function getAutoCompactWindowHint(
  model: string,
  autoCompactWindow: number | undefined,
): string | null {
  const canonicalModel = getCanonicalName(model)
  if (getServedAutoCompactWindow(canonicalModel) === undefined) return null
  const { source, configured } = resolveAutoCompactWindow(
    model,
    autoCompactWindow,
  )
  const modelWindow = getContextWindowForModel(model, getSdkBetas())
  if (source !== 'auto' || configured >= modelWindow) return null
  return `Compacting at auto window (${formatTokens(configured)} tokens) · /autocompact to configure`
}

/**
 * Run a compaction with the context's compaction events, response length
 * updates and notifications turned into events: they are yielded while it
 * runs, and its result is returned. A notification with JSX or a `fold` cannot
 * travel as an event and still goes to the context's `addNotification`.
 */
export async function* yieldCompactEvents<T>(
  compact: (context: ToolUseContext) => Promise<T>,
  toolUseContext: ToolUseContext,
): AsyncGenerator<CompactEvent | ToolNotification, T> {
  const events = new Stream<CompactEvent | ToolNotification>()
  const context: ToolUseContext = {
    ...toolUseContext,
    onCompactEvent: event => events.enqueue(event),
    resetResponseLength: () =>
      events.enqueue({ type: 'response_length', op: 'reset' }),
    addResponseLength: delta =>
      events.enqueue({ type: 'response_length', op: 'add', delta }),
    addNotification: notification => {
      if (
        'text' in notification &&
        !('jsx' in notification) &&
        notification.fold === undefined
      ) {
        events.enqueue({
          type: 'notification',
          notification: {
            key: notification.key,
            text: notification.text,
            priority: notification.priority,
            color: notification.color,
            timeoutMs: notification.timeoutMs,
          },
        })
      } else {
        toolUseContext.addNotification?.(notification)
      }
    },
  }
  let result: T
  void compact(context).then(
    value => {
      result = value
      events.done()
    },
    error => events.error(error),
  )
  yield* events
  return result!
}
