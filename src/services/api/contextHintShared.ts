import { APIError } from '@anthropic-ai/sdk'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'

export function isContextHintEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_hazel_osprey', false)
}

/** The server rejected the context_hint request (422 / 424). */
export function isContextHintRejectedError(error: unknown): boolean {
  return (
    error instanceof APIError && (error.status === 422 || error.status === 424)
  )
}

/** An invalid_request event in the middle of a stream (no HTTP status). */
export function isStreamInvalidRequestError(error: unknown): boolean {
  if (!(error instanceof APIError)) return false
  if (error.status !== undefined) return false
  return (
    (error.error as { error?: { type?: string } } | undefined)?.error?.type ===
    'invalid_request_error'
  )
}

export function isContextHintConflictError(error: unknown): boolean {
  return error instanceof APIError && error.status === 409
}

/** The server does not recognise the anthropic-beta header value. */
export function isUnknownBetaHeaderError(error: unknown): boolean {
  if (!(error instanceof APIError)) return false
  if (error.status !== 400) return false
  const message = error.message ?? ''
  return (
    message.includes('Unexpected value') && message.includes('anthropic-beta')
  )
}

export function getErrorRequestId(error: unknown): string | undefined {
  if (error instanceof APIError) return error.requestID ?? undefined
  return
}

export function logContextHintReject(params: {
  requestId: string | undefined
  preCompactTokenEstimate: number
  postCompactTokenEstimate: number
  tokensSaved: number
  thinkingCleared: boolean
  mcApplied: boolean
  mcTokensSaved: number
}): void {
  logEvent('tengu_context_hint_reject', {
    requestId:
      params.requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    preCompactTokenEstimate: params.preCompactTokenEstimate,
    postCompactTokenEstimate: params.postCompactTokenEstimate,
    tokensSaved: params.tokensSaved,
    thinkingCleared: params.thinkingCleared,
    mcApplied: params.mcApplied,
    mcTokensSaved: params.mcTokensSaved,
  })
}

export function logContextHintBusyFallback(
  requestId: string | undefined,
  status: number,
): void {
  logEvent('tengu_context_hint_busy_fallback', {
    requestId:
      requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    status,
  })
}

export function logThinkingClearLatched(
  trigger: string,
  estimatedThinkingTokens: number,
): void {
  logEvent('tengu_thinking_clear_latched', {
    trigger:
      trigger as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    estimatedThinkingTokens,
  })
}

export const CONTEXT_HINT_BETA_HEADER = 'context-hint-2026-04-09'
