/**
 * Precomputed compaction: the summary reactive compact would need is produced
 * in the background once the context is under pressure, and swapped in when
 * the API rejects the prompt as too long.
 */

import type { QuerySource } from '../../constants/querySource.js'
import type { ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage } from '../../utils/errors.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import { executePreCompactHooks } from '../../utils/hooks.js'
import { logError } from '../../utils/log.js'
import { tokenCountWithEstimation } from '../../utils/tokens.js'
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
import { normalizeQuerySourceForTelemetry } from '../analytics/querySourceCategory.js'
import {
  hasReachedPrecomputeThreshold,
  isAutoCompactEnabled,
  isAutoCompactWindowConfigurable,
} from './autoCompact.js'
import type { CompactionResult } from './compact.js'
import {
  type GroupedSummaryFailureReason,
  type GroupedSummaryResult,
  summarizeGroupsForReactiveCompact,
} from './compactGroupSummary.js'

type GroupedSummary = Extract<GroupedSummaryResult, { ok: true }>['result']

type EntryBase = {
  precomputedAtUuid: string
  preCompactTokens: number
  startedAt: number
  abortController: AbortController
  preCompactHookDisplay: string | undefined
  /** Resolves when the background run is over */
  settled: Promise<void>
}
type PendingEntry = EntryBase & { status: 'pending'; readyDurationMs?: never }
type ReadyEntry = EntryBase & {
  status: 'ready'
  result: GroupedSummary
  readyDurationMs: number
}
type FailedEntry = EntryBase & {
  status: 'failed'
  failure: PrecomputeFailure
  readyDurationMs?: never
}
type PrecomputeEntry = PendingEntry | ReadyEntry | FailedEntry

/** Why a background run produced no summary */
export type PrecomputeFailure = {
  reason: GroupedSummaryFailureReason
  /** 'timeout' or 'api_error' for an 'error' reason, else the reason */
  cause: Exclude<GroupedSummaryFailureReason, 'error'> | 'timeout' | 'api_error'
  attempts: number
  status: number | undefined
  detail: string | undefined
  durationMs: number
}

/** A finished precomputed summary, ready to be applied */
export type PrecomputedSwap = {
  compactResult: GroupedSummary
  preCompactHookDisplay: string | undefined
  /** Messages added since the summary was started */
  messagesSince: Message[]
  statusAtPTL: PrecomputeEntry['status']
  leadMs: number
  totalMs: number
  /** The summary came from another agent's precompute */
  borrowed: boolean
}

/** What became of the precompute when the prompt was rejected */
export type PrecomputeOutcome =
  | { kind: 'applied'; swap: PrecomputedSwap }
  | {
      kind: 'failed'
      failure: PrecomputeFailure
      statusAtPTL: PrecomputeEntry['status']
    }
  | { kind: 'aborted' }
  | { kind: 'none' }

// One entry per agent, 'main' for the main thread
const precomputes = new Map<string, PrecomputeEntry>()
// Background runs started for each of those keys; cleared when a subagent exits
const precomputeAttemptCounts = new Map<string, number>()

type GroupedSummaryFailure = Extract<GroupedSummaryResult, { ok: false }>

function describePrecomputeFailure(
  summary: GroupedSummaryFailure,
  durationMs: number,
): PrecomputeFailure {
  const cause =
    summary.reason === 'error'
      ? summary.isTimeout
        ? 'timeout'
        : 'api_error'
      : summary.reason
  return {
    reason: summary.reason,
    cause,
    attempts: summary.attempts,
    status: summary.status,
    detail: summary.detail,
    durationMs,
  }
}

function precomputeKey(agentId: string | undefined): string {
  return agentId ?? 'main'
}

function isPrecomputedCompactEnabled(): boolean {
  if (!isAutoCompactEnabled()) return false
  if (isAutoCompactWindowConfigurable()) return false
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_sepia_moth', false)
}

export function isPrecomputeSkippedSource(querySource: QuerySource): boolean {
  if (querySource === 'compact') return true
  return false
}

// The background run reports no progress and has its own abort controller
function createPrecomputeContext(
  context: ToolUseContext,
  abortController: AbortController,
): ToolUseContext {
  return {
    ...context,
    abortController,
    onCompactEvent: undefined,
  }
}

export function shouldStartPrecompute(params: {
  compactionResult: CompactionResult | undefined
  /** A fork that borrows its parent's precompute until it compacts itself */
  isPreFirstCompactFork?: boolean
  consecutiveFailures: number | undefined
  hasAttemptedReactiveCompact: boolean
  lastTransitionReason: string | undefined
  isReactiveFallbackEnabled: boolean
  contextTokens: number
  model: string
  autoCompactWindow: number | undefined
}): boolean {
  if (params.compactionResult !== undefined) return false
  if (params.isPreFirstCompactFork) return false
  if (params.consecutiveFailures !== undefined) return false
  if (params.hasAttemptedReactiveCompact) return false
  if (params.lastTransitionReason === 'precomputed_compact_swap') return false
  if (!isPrecomputedCompactEnabled()) return false
  if (!params.isReactiveFallbackEnabled) return false
  return hasReachedPrecomputeThreshold(
    params.contextTokens,
    params.model,
    params.autoCompactWindow,
  )
}

/** Starts the background summary; the caller does not wait for it */
export function startPrecompute(params: {
  querySource: QuerySource
  messages: Message[]
  cacheSafeParams: CacheSafeParams
  /** What armed the precompute */
  armTrigger?: 'estimate' | 'api_response'
  /** The response's input tokens less the estimate of them */
  estimateGapTokens?: number
}): boolean {
  const {
    querySource,
    messages,
    cacheSafeParams,
    armTrigger = 'estimate',
    estimateGapTokens,
  } = params
  const { toolUseContext } = cacheSafeParams
  const key = precomputeKey(toolUseContext.agentId)
  if (!isPrecomputedCompactEnabled()) return false
  if (isPrecomputeSkippedSource(querySource)) return false
  const existing = precomputes.get(key)
  if (existing !== undefined && existing.status !== 'failed') return false
  const lastUuid = messages.at(-1)?.uuid
  if (lastUuid === undefined) return false
  const abortController = new AbortController()
  const startedAt = performance.now()
  const preCompactTokens = tokenCountWithEstimation(messages)
  const context = createPrecomputeContext(toolUseContext, abortController)
  const summaryParams = { ...cacheSafeParams, toolUseContext: context }
  const querySourceForEvent = normalizeQuerySourceForTelemetry(
    querySource,
  ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  const attemptNumber = (precomputeAttemptCounts.get(key) ?? 0) + 1
  precomputeAttemptCounts.set(key, attemptNumber)
  logEvent('tengu_precomputed_compact_started', {
    preCompactTokens,
    messageCount: messages.length,
    querySource: querySourceForEvent,
    precomputeAttemptNumber: attemptNumber,
    armTrigger:
      armTrigger as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...(estimateGapTokens !== undefined && { estimateGapTokens }),
  })
  logForDebugging(
    `precomputed compact: started (${key}, ${messages.length} msgs, ~${preCompactTokens} tok, attempt ${attemptNumber}, trigger ${armTrigger})`,
  )
  const settled = (async () => {
    const hookResult = await executePreCompactHooks(
      { trigger: 'auto', customInstructions: null },
      abortController.signal,
    ).catch(error => {
      logError(error)
      return {} as Awaited<ReturnType<typeof executePreCompactHooks>>
    })
    if (hookResult.blockedBy) {
      logForDebugging(
        `Precomputed compact blocked by PreCompact hook: ${hookResult.blockedBy}`,
      )
      updatePendingPrecompute(key, abortController, null)
      return
    }
    if (abortController.signal.aborted) {
      updatePendingPrecompute(key, abortController, null)
      return
    }
    const summary = await summarizeGroupsForReactiveCompact(
      messages,
      summaryParams,
      { customInstructions: hookResult.newCustomInstructions },
    ).catch((error): GroupedSummaryResult => ({
      ok: false,
      reason: 'error',
      attempts: 0,
      totalGroups: 0,
      detail: errorMessage(error),
      status: undefined,
      isTimeout: false,
    }))
    const durationMs = Math.round(performance.now() - startedAt)
    logForDebugging(
      `precomputed compact: ${summary.ok ? 'ready' : `failed (${summary.reason})`} (${key}, ${durationMs}ms)`,
    )
    if (!summary.ok) {
      // The reason discardPrecompute gave the abort
      const clearReason =
        summary.reason === 'aborted' &&
        typeof abortController.signal.reason === 'string'
          ? abortController.signal.reason
          : undefined
      const failure = describePrecomputeFailure(
        summary as GroupedSummaryFailure,
        durationMs,
      )
      logEvent('tengu_precomputed_compact_failed', {
        reason:
          summary.reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        cause:
          failure.cause as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        status: failure.status,
        durationMs,
        querySource: querySourceForEvent,
        preCompactTokens,
        precomputeAttemptNumber: attemptNumber,
        ...(clearReason !== undefined && {
          clearReason:
            clearReason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
      })
      if (summary.reason === 'aborted') {
        logFeatureSad('compact_precomputed', 'compact_precomputed_aborted')
      } else {
        logFeatureBad(
          'compact_precomputed',
          `compact_precomputed_${summary.reason}`,
        )
      }
      updatePendingPrecompute(key, abortController, entry => ({
        ...entry,
        status: 'failed',
        failure,
      }))
      return
    }
    logEvent('tengu_precomputed_compact_ready', {
      durationMs,
      attempts: summary.result.attempt,
      groupsPreserved: summary.result.groupsPreserved,
      totalGroups: summary.result.totalGroups,
      querySource: querySourceForEvent,
      preCompactTokens,
      precomputeAttemptNumber: attemptNumber,
    })
    logFeatureOk('compact_precomputed')
    updatePendingPrecompute(key, abortController, entry => ({
      ...entry,
      status: 'ready',
      result: summary.result,
      readyDurationMs: durationMs,
      preCompactHookDisplay: hookResult.userDisplayMessage,
    }))
  })()
  const entry: PendingEntry = {
    status: 'pending',
    precomputedAtUuid: lastUuid,
    preCompactTokens,
    startedAt,
    abortController,
    preCompactHookDisplay: undefined,
    settled,
  }
  precomputes.set(key, entry)
  return true
}

// Changes an entry only while it is still the pending one that run created;
// a null update drops it
function updatePendingPrecompute(
  key: string,
  abortController: AbortController,
  update: ((entry: PendingEntry) => PrecomputeEntry) | null,
): void {
  const entry = precomputes.get(key)
  if (
    entry?.status !== 'pending' ||
    entry.abortController !== abortController
  ) {
    return
  }
  if (update === null) {
    precomputes.delete(key)
    return
  }
  precomputes.set(key, update(entry))
}

function getPrecompute(
  agentId: string | undefined,
): PrecomputeEntry | undefined {
  return precomputes.get(precomputeKey(agentId))
}

type ConsumedPrecompute =
  | {
      kind: 'ready'
      ready: ReadyEntry
      statusAtPTL: PrecomputeEntry['status']
    }
  | {
      kind: 'failed'
      failure: PrecomputeFailure
      statusAtPTL: PrecomputeEntry['status']
    }
  | { kind: 'turn_aborted'; statusAtPTL: PrecomputeEntry['status'] }

// Like consumePrecompute (below), for another agent's entry, which stays in place
async function borrowPrecompute(
  key: string,
  signal: AbortSignal,
): Promise<Exclude<ConsumedPrecompute, { kind: 'failed' }> | null> {
  const entry = precomputes.get(key)
  if (entry === undefined || signal.aborted) return null
  const statusAtPTL = entry.status
  if (entry.status === 'pending') {
    logForDebugging(`precomputed compact: awaiting borrowed in-flight (${key})`)
    const turnAborted = await Promise.race([
      entry.settled.then(() => false),
      new Promise<boolean>(resolve => {
        signal.addEventListener('abort', () => resolve(true), { once: true })
      }),
    ])
    if (turnAborted) {
      logForDebugging(
        `precomputed compact: turn aborted while borrowing (${key}) — leaving entry`,
      )
      return { kind: 'turn_aborted', statusAtPTL }
    }
  }
  const current = precomputes.get(key)
  logForDebugging(
    `precomputed compact: borrowed (${key}, ${current?.status ?? 'gone'})`,
  )
  return current?.status === 'ready'
    ? { kind: 'ready', ready: current, statusAtPTL }
    : null
}

// Takes the entry out, first waiting for a running summary. An abort of the
// turn while waiting leaves the entry in place.
async function consumePrecompute(
  agentId: string | undefined,
  signal: AbortSignal,
): Promise<ConsumedPrecompute | null> {
  const key = precomputeKey(agentId)
  const entry = precomputes.get(key)
  if (entry === undefined || signal.aborted) return null
  const statusAtPTL = entry.status
  if (entry.status === 'pending') {
    logForDebugging(`precomputed compact: awaiting in-flight (${key})`)
    const turnAborted = await Promise.race([
      entry.settled.then(() => false),
      new Promise<boolean>(resolve => {
        signal.addEventListener('abort', () => resolve(true), { once: true })
      }),
    ])
    if (turnAborted) {
      logForDebugging(
        `precomputed compact: turn aborted while awaiting (${key}) — leaving entry`,
      )
      return { kind: 'turn_aborted', statusAtPTL }
    }
  }
  const current = precomputes.get(key)
  precomputes.delete(key)
  logForDebugging(
    `precomputed compact: consumed (${key}, ${current?.status ?? 'gone'})`,
  )
  switch (current?.status) {
    case 'ready':
      return { kind: 'ready', ready: current, statusAtPTL }
    case 'failed':
      return { kind: 'failed', failure: current.failure, statusAtPTL }
    case 'pending':
    case undefined:
      return null
  }
}

/**
 * Called after a withheld prompt-too-long: hands over the precomputed summary
 * if there is one, and reports what became of it. emittedEarlyCompactStart
 * tells the caller that compact_start was already sent while waiting. With
 * borrowFrom, the summary precomputed under that key is tried first, then the
 * agent's own.
 */
export async function takePrecomputedSwap(params: {
  toolUseContext: ToolUseContext
  messages: Message[]
  isWithheld413: boolean | undefined
  hasAttemptedReactiveCompact: boolean
  ptlDetectedAt: number
  borrowFrom?: string
  querySource?: QuerySource
}): Promise<{
  outcome: PrecomputeOutcome
  swap: PrecomputedSwap | undefined
  emittedEarlyCompactStart: boolean
}> {
  const { toolUseContext, messages, ptlDetectedAt, borrowFrom, querySource } =
    params
  const querySourceForEvent = normalizeQuerySourceForTelemetry(
    querySource,
  ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  // Reports the outcome and gives the caller its result
  const settle = (
    outcome: PrecomputeOutcome,
    emittedEarlyCompactStart: boolean,
  ) => {
    const waitedMs = Math.round(performance.now() - ptlDetectedAt)
    const statusAtPTL =
      outcome.kind === 'applied'
        ? outcome.swap.statusAtPTL
        : outcome.kind === 'failed'
          ? outcome.statusAtPTL
          : undefined
    logEvent('tengu_precomputed_compact_consumed', {
      kind: outcome.kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      querySource: querySourceForEvent,
      waitedMs,
      statusAtPTL:
        statusAtPTL as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(outcome.kind === 'applied' && {
        borrowed: outcome.swap.borrowed,
        precomputeTotalMs: Math.round(outcome.swap.totalMs),
      }),
      ...(outcome.kind === 'failed' && {
        failureReason:
          outcome.failure.reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        failureCause:
          outcome.failure.cause as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        failureStatus: outcome.failure.status,
        failureAttempts: outcome.failure.attempts,
        failureDurationMs: outcome.failure.durationMs,
      }),
    })
    return {
      outcome,
      swap: outcome.kind === 'applied' ? outcome.swap : undefined,
      emittedEarlyCompactStart,
    }
  }
  const eligible =
    params.isWithheld413 &&
    !params.hasAttemptedReactiveCompact &&
    !isPrecomputeSkippedSource(querySource) &&
    isPrecomputedCompactEnabled()
  if (!eligible) {
    return {
      outcome: { kind: 'none' },
      swap: undefined,
      emittedEarlyCompactStart: false,
    }
  }
  const signal = toolUseContext.abortController.signal
  const isPending =
    (borrowFrom !== undefined
      ? precomputes.get(borrowFrom)
      : getPrecompute(toolUseContext.agentId)
    )?.status === 'pending'
  if (isPending) {
    toolUseContext.onCompactEvent?.({
      type: 'compact_progress',
      event: { type: 'compact_start' },
    })
    toolUseContext.onCompactEvent?.({
      type: 'sdk_status',
      status: 'compacting',
    })
  }
  let consumed: ConsumedPrecompute | null = null
  let borrowed = false
  if (borrowFrom !== undefined) {
    consumed = await borrowPrecompute(borrowFrom, signal)
    borrowed = consumed !== null
  }
  consumed ??= await consumePrecompute(toolUseContext.agentId, signal)
  if (consumed === null) return settle({ kind: 'none' }, isPending)
  if (consumed.kind === 'turn_aborted') {
    return settle({ kind: 'aborted' }, isPending)
  }
  if (consumed.kind === 'failed') {
    return settle(
      {
        kind: 'failed',
        failure: consumed.failure,
        statusAtPTL: consumed.statusAtPTL,
      },
      isPending,
    )
  }
  const messagesSince = messagesAfter(
    messages,
    consumed.ready.precomputedAtUuid,
  )
  if (messagesSince === null) {
    if (borrowed) {
      logEvent('tengu_precompute_borrow_boundary_miss', {
        querySource: querySourceForEvent,
      })
    } else {
      logPrecomputeDiscarded(
        consumed.ready,
        'boundary_uuid_missing',
        querySource,
      )
    }
    return settle({ kind: 'none' }, isPending)
  }
  const statusAtPTL = consumed.statusAtPTL === 'pending' ? 'pending' : 'ready'
  return settle(
    {
      kind: 'applied',
      swap: {
        compactResult: consumed.ready.result,
        preCompactHookDisplay: consumed.ready.preCompactHookDisplay,
        messagesSince,
        statusAtPTL,
        leadMs: ptlDetectedAt - consumed.ready.startedAt,
        totalMs: consumed.ready.readyDurationMs,
        borrowed,
      },
    },
    isPending,
  )
}

// What came after the message the summary was started at, without progress
// messages; null when that message is gone
function messagesAfter(messages: Message[], uuid: string): Message[] | null {
  const index = messages.findIndex(message => message.uuid === uuid)
  if (index === -1) return null
  return messages.slice(index + 1).filter(message => message.type !== 'progress')
}

function logPrecomputeDiscarded(
  entry: PrecomputeEntry,
  reason: string,
  querySource: QuerySource | undefined,
): void {
  logEvent('tengu_precomputed_compact_discarded', {
    reason:
      reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ageMs: Math.round(performance.now() - entry.startedAt),
    readyDurationMs: entry.readyDurationMs,
    preCompactTokens: entry.preCompactTokens,
    querySource: normalizeQuerySourceForTelemetry(
      querySource,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  logForDebugging(
    `precomputed compact: discarded (${reason}, age ${Math.round(performance.now() - entry.startedAt)}ms)`,
  )
}

/** Drops an agent's entry, aborting a run that is still going */
export function discardPrecompute(
  agentId: string | undefined,
  reason: 'subagent_exit' | 'post_compact_cleanup',
  querySource?: QuerySource,
): void {
  const key = precomputeKey(agentId)
  const entry = precomputes.get(key)
  if (entry?.status === 'ready') {
    logPrecomputeDiscarded(entry, reason, querySource)
  }
  entry?.abortController.abort(reason)
  precomputes.delete(key)
  if (reason === 'subagent_exit') precomputeAttemptCounts.delete(key)
}
