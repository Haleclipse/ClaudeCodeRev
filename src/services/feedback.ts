/**
 * Feedback report submission shared by the /feedback dialog, the
 * submit_feedback control request and transcript sharing: availability checks,
 * redaction, report assembly, the upload to claude_cli_feedback and the local
 * bundle written when the report cannot be uploaded.
 */

import axios from 'axios'
import { randomBytes } from 'crypto'
import { createWriteStream } from 'fs'
import { mkdir, rm } from 'fs/promises'
import { join } from 'path'
import {
  getLastAPIRequest,
  getLastCancelledAPIMessageId,
  getOriginalCwd,
} from '../bootstrap/state.js'
import { getOauthConfig } from '../constants/oauth.js'
import { SYNTHETIC_MODEL } from '../constants/messages.js'
import type { AssistantMessage, Message } from '../types/message.js'
import { checkAndRefreshOAuthTokenIfNeeded } from '../utils/auth.js'
import { buildChunkedContentPayload } from '../utils/chunkedJsonPayload.js'
import { flushDebugLogs, getDebugLogPath } from '../utils/debug.js'
import { env } from '../utils/env.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from '../utils/envUtils.js'
import { errorMessage } from '../utils/errors.js'
import { tailFile } from '../utils/fsOperations.js'
import { getHead, getIsGit } from '../utils/git.js'
import { getAuthHeaders, getUserAgent } from '../utils/http.js'
import { getInMemoryErrors, logError } from '../utils/log.js'
import { normalizeMessagesForAPI } from '../utils/messages.js'
import { getAPIProvider } from '../utils/model/providers.js'
import { isEssentialTrafficOnly } from '../utils/privacyLevel.js'
import { redact, redactObject } from '../utils/redact.js'
import {
  extractTeammateTranscriptsFromTasks,
  getTranscriptPath,
  loadAllSubagentTranscriptsFromDisk,
} from '../utils/sessionStorage.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from './analytics/featureHealth.js'
import { logEventTo1P } from './analytics/firstPartyEventLogger.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from './analytics/index.js'
import { isPolicyAllowed } from './policyLimits/index.js'
import {
  collectSessionTranscripts,
  type FeedbackScope,
} from './recentSessionTranscripts.js'

/** Where the feedback flow was initiated */
export type FeedbackSurface = 'cli' | 'ccd' | 'ccr' | 'sdk'

export type { FeedbackScope } from './recentSessionTranscripts.js'

/**
 * What /feedback does in this session: upload the report, save it as a local
 * bundle (no upload channel), or nothing
 */
export type FeedbackAvailability =
  | { kind: 'post' }
  | { kind: 'disabled'; reason: string }
  | { kind: 'bundle'; cause: 'provider' | 'no_creds'; label: string }

type BackgroundTasks = {
  [taskId: string]: {
    type: string
    identity?: { agentId: string }
    messages?: Message[]
  }
}

type FeedbackData = {
  // latestAssistantMessageId is the message ID from the latest main model call
  latestAssistantMessageId: string | null
  latestAssistantAPIMessageId: string | null
  lastInterruptedAssistantAPIMessageId: string | null
  message_count: number
  datetime: string
  description: string
  surface: FeedbackSurface
  scope: FeedbackScope
  platform: string
  gitRepo: boolean
  commitSha: string | null
  version: string | null
  transcript: Message[]
  subagentTranscripts?: { [agentId: string]: Message[] }
  rawTranscriptJsonl?: string
  recentSessionTranscripts?: Record<string, string>
  debugLog?: string
}

export function getFeedbackAvailability(): FeedbackAvailability {
  if (isEnvTruthy(process.env.DISABLE_FEEDBACK_COMMAND)) {
    return {
      kind: 'disabled',
      reason:
        '/feedback has been disabled via the DISABLE_FEEDBACK_COMMAND environment variable',
    }
  }
  if (isEnvTruthy(process.env.DISABLE_BUG_COMMAND)) {
    return {
      kind: 'disabled',
      reason:
        '/feedback has been disabled via the DISABLE_BUG_COMMAND environment variable',
    }
  }
  if (isEssentialTrafficOnly()) {
    return {
      kind: 'disabled',
      reason:
        '/feedback has been disabled via the CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC environment variable',
    }
  }
  if (!isPolicyAllowed('allow_product_feedback')) {
    return {
      kind: 'disabled',
      reason: "/feedback has been disabled by your organization's policy",
    }
  }
  switch (getAPIProvider()) {
    case 'bedrock':
      return { kind: 'bundle', cause: 'provider', label: 'Amazon Bedrock' }
    case 'vertex':
      return { kind: 'bundle', cause: 'provider', label: 'Vertex AI' }
    case 'foundry':
      return { kind: 'bundle', cause: 'provider', label: 'Microsoft Foundry' }
    case 'anthropicAws':
      return {
        kind: 'bundle',
        cause: 'provider',
        label: 'Claude Platform on AWS',
      }
    case 'mantle':
      return {
        kind: 'bundle',
        cause: 'provider',
        label: 'Amazon Bedrock (Mantle)',
      }
    case 'gateway':
      return { kind: 'bundle', cause: 'provider', label: 'an API gateway' }
    case 'firstParty':
  }
  if (getAuthHeaders().error) {
    return {
      kind: 'bundle',
      cause: 'no_creds',
      label: 'no Anthropic credentials',
    }
  }
  return { kind: 'post' }
}

// Why the report can't be uploaded from this session, or null when it can.
export function getFeedbackUnavailableReason(): string | null {
  const availability = getFeedbackAvailability()
  if (availability.kind === 'post') return null
  if (availability.kind === 'disabled') return availability.reason
  if (availability.cause === 'no_creds') {
    return `/feedback requires Anthropic credentials (OAuth or API key). Report issues at ${ISSUES_URL}`
  }
  return `/feedback is not available when using ${availability.label}. Report issues at ${ISSUES_URL}`
}

const ISSUES_URL = 'https://github.com/anthropics/claude-code/issues'
// Fields of the feedback data serialized element by element (arrays) and
// entry by entry (objects of arrays) when building the request body
const FEEDBACK_ARRAY_FIELDS = new Set(['transcript'])
const FEEDBACK_RECORD_FIELDS = new Set(['subagentTranscripts'])
const RAW_TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024
const DEBUG_LOG_TAIL_BYTES = 2 * 1024 * 1024
const MAX_FEEDBACK_PAYLOAD_BYTES = 8 * 1024 * 1024

// Get sanitized error logs with sensitive information redacted
export function getSanitizedErrorLogs(): Array<{
  error?: string
  timestamp?: string
}> {
  // Sanitize error logs to remove any API keys
  return getInMemoryErrors().map(errorInfo => {
    // Create a copy of the error info to avoid modifying the original
    const errorCopy = { ...errorInfo } as { error?: string; timestamp?: string }

    // Sanitize error if present and is a string
    if (errorCopy && typeof errorCopy.error === 'string') {
      errorCopy.error = redact(errorCopy.error)
    }

    return errorCopy
  })
}

// The tail of this session's debug log, redacted; null without a log file
async function loadDebugLogTail(): Promise<string | null> {
  const path = getDebugLogPath()
  if (!path) return null
  try {
    await flushDebugLogs()
    const { content, bytesRead, bytesTotal } = await tailFile(
      path,
      DEBUG_LOG_TAIL_BYTES,
    )
    let log = content
    if (bytesRead < bytesTotal) {
      // Truncated: drop the partial first line
      log = log.slice(log.indexOf('\n') + 1)
      log = `[debug log truncated to last ${bytesRead} of ${bytesTotal} bytes]\n${log}`
    }
    return redact(log)
  } catch {
    return null
  }
}

// Everything a report gathers from disk and the environment: the transcripts,
// git state, terminal details and the ids of the latest reply
async function collectFeedbackContext({
  messages,
  backgroundTasks = {},
  diskSubagentTranscripts,
  scope = 'session',
  maxRawTranscriptBytes,
}: {
  messages: Message[]
  backgroundTasks?: BackgroundTasks
  diskSubagentTranscripts: ReturnType<
    typeof loadAllSubagentTranscriptsFromDisk
  >
  scope?: FeedbackScope
  maxRawTranscriptBytes?: number
}) {
  const transcriptPath = getTranscriptPath()
  const [diskTranscripts, sessionTranscripts, isGit, head] = await Promise.all([
    diskSubagentTranscripts,
    collectSessionTranscripts({
      transcriptPath,
      scope,
      maxRawTranscriptBytes,
    }),
    getIsGit(),
    getHead(),
  ])
  const teammateTranscripts =
    extractTeammateTranscriptsFromTasks(backgroundTasks)
  const subagentTranscripts = { ...diskTranscripts, ...teammateTranscripts }
  const teammateIds = new Set(Object.keys(teammateTranscripts))
  // The IDs of the latest reply that came from the model
  const lastAssistantMessage = messages.findLast(
    (message): message is AssistantMessage =>
      message.type === 'assistant' && message.message.model !== SYNTHETIC_MODEL,
  )

  return {
    transcriptPath,
    rawTranscriptJsonl: sessionTranscripts.rawTranscriptJsonl,
    recentSessionTranscripts: sessionTranscripts.recentSessionTranscripts,
    subagentTranscripts,
    teammateIds,
    isGit,
    commitSha: head || null,
    workingDirectory: getOriginalCwd(),
    platform: env.platform,
    terminal: env.terminal,
    version: MACRO.VERSION,
    latestAssistantMessageId: lastAssistantMessage?.requestId ?? null,
    latestAssistantAPIMessageId: lastAssistantMessage?.message.id ?? null,
  }
}

async function buildFeedbackData({
  messages,
  description,
  surface,
  scope = 'session',
  backgroundTasks = {},
}: {
  messages: Message[]
  description: string
  surface: FeedbackSurface
  scope?: FeedbackScope
  backgroundTasks?: BackgroundTasks
}) {
  const [context, debugLog] = await Promise.all([
    collectFeedbackContext({
      messages,
      backgroundTasks,
      diskSubagentTranscripts: loadAllSubagentTranscriptsFromDisk(),
      scope,
      maxRawTranscriptBytes: RAW_TRANSCRIPT_TAIL_BYTES,
    }),
    loadDebugLogTail(),
  ])

  return {
    latestAssistantMessageId: context.latestAssistantMessageId,
    latestAssistantAPIMessageId: context.latestAssistantAPIMessageId,
    lastInterruptedAssistantAPIMessageId: getLastCancelledAPIMessageId(),
    message_count: messages.length,
    datetime: new Date().toISOString(),
    description,
    surface,
    scope,
    platform: context.platform,
    gitRepo: context.isGit,
    commitSha: context.commitSha,
    terminal: context.terminal,
    version: context.version,
    transcript: normalizeMessagesForAPI(messages),
    errors: getSanitizedErrorLogs(),
    lastApiRequest: getLastAPIRequest(),
    ...(Object.keys(context.subagentTranscripts).length > 0 && {
      subagentTranscripts: context.subagentTranscripts,
    }),
    ...(context.rawTranscriptJsonl && {
      rawTranscriptJsonl: context.rawTranscriptJsonl,
    }),
    ...(context.recentSessionTranscripts && {
      recentSessionTranscripts: context.recentSessionTranscripts,
    }),
    ...(debugLog && { debugLog }),
  }
}

// Helper function to sanitize and log errors without exposing API keys
function sanitizeAndLogError(err: unknown): void {
  if (err instanceof Error) {
    // Create a copy with potentially sensitive info redacted
    const safeError = new Error(redact(err.message))

    // Also redact the stack trace if present
    if (err.stack) {
      safeError.stack = redact(err.stack)
    }

    logError(safeError)
  } else {
    // For non-Error objects, convert to string and redact sensitive info
    const errorString = redact(String(err))
    logError(new Error(errorString))
  }
}

export type FeedbackFailureReason =
  | 'payload_too_large_precheck'
  | 'auth_error'
  | 'missing_feedback_id'
  | 'http_error'
  | 'payload_too_large_range_error'
  | 'payload_too_large_413'
  | 'payload_too_large_timeout'
  | 'zdr_org'
  | 'timeout'
  | 'network_error'

async function submitFeedback(
  data: FeedbackData,
  signal?: AbortSignal,
): Promise<{
  success: boolean
  feedbackId?: string
  isZdrOrg?: boolean
  payloadTooLarge?: boolean
  failureReason?: FeedbackFailureReason
  statusCode?: number
}> {
  if (isEssentialTrafficOnly()) {
    return { success: false }
  }

  let payloadBytes = 0
  try {
    const body = buildChunkedContentPayload(
      data,
      FEEDBACK_ARRAY_FIELDS,
      FEEDBACK_RECORD_FIELDS,
    )
    payloadBytes = body.length
    if (payloadBytes > MAX_FEEDBACK_PAYLOAD_BYTES) {
      return {
        success: false,
        payloadTooLarge: true,
        failureReason: 'payload_too_large_precheck',
      }
    }

    // Ensure OAuth token is fresh before getting auth headers
    // This prevents 401 errors from stale cached tokens
    await checkAndRefreshOAuthTokenIfNeeded()

    const authResult = getAuthHeaders()
    if (authResult.error) {
      return { success: false, failureReason: 'auth_error' }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': getUserAgent(),
      ...authResult.headers,
    }

    const response = await axios.post(
      `${getOauthConfig().BASE_API_URL}/api/claude_cli_feedback`,
      body,
      {
        headers,
        timeout: 30000, // 30 second timeout to prevent hanging
        signal,
      },
    )

    if (response.status === 200) {
      const result = response.data
      if (result?.feedback_id) {
        return { success: true, feedbackId: result.feedback_id }
      }
      sanitizeAndLogError(
        new Error(
          'Failed to submit feedback: request did not return feedback_id',
        ),
      )
      return { success: false, failureReason: 'missing_feedback_id' }
    }

    sanitizeAndLogError(
      new Error('Failed to submit feedback:' + response.status),
    )
    return {
      success: false,
      failureReason: 'http_error',
      statusCode: response.status,
    }
  } catch (err) {
    // Handle cancellation/abort - don't log as error
    if (axios.isCancel(err)) {
      return { success: false }
    }

    if (err instanceof RangeError) {
      return {
        success: false,
        payloadTooLarge: true,
        failureReason: 'payload_too_large_range_error',
      }
    }
    if (axios.isAxiosError(err)) {
      if (err.response?.status === 413) {
        return {
          success: false,
          payloadTooLarge: true,
          failureReason: 'payload_too_large_413',
          statusCode: 413,
        }
      }
      if (
        err.code === 'ECONNABORTED' &&
        payloadBytes > MAX_FEEDBACK_PAYLOAD_BYTES / 8
      ) {
        return {
          success: false,
          payloadTooLarge: true,
          failureReason: 'payload_too_large_timeout',
        }
      }
    }

    if (axios.isAxiosError(err) && err.response?.status === 403) {
      const errorData = err.response.data
      if (
        errorData?.error?.type === 'permission_error' &&
        errorData?.error?.message?.includes('Custom data retention settings')
      ) {
        sanitizeAndLogError(
          new Error(
            'Cannot submit feedback because custom data retention settings are enabled',
          ),
        )
        return {
          success: false,
          isZdrOrg: true,
          failureReason: 'zdr_org',
          statusCode: 403,
        }
      }
    }
    // Use our safe error logging function to avoid leaking API keys
    sanitizeAndLogError(err)
    if (axios.isAxiosError(err) && err.response) {
      return {
        success: false,
        failureReason: 'http_error',
        statusCode: err.response.status,
      }
    }
    return {
      success: false,
      failureReason:
        axios.isAxiosError(err) && err.code === 'ECONNABORTED'
          ? 'timeout'
          : 'network_error',
    }
  }
}

export type FeedbackReportResult = {
  success: boolean
  feedbackId?: string
  retriedAfterTooLarge?: boolean
  isZdrOrg?: boolean
  failureReason?: FeedbackFailureReason
  statusCode?: number
}

/**
 * Assemble and upload a feedback report, retrying with fewer fields when it is
 * too large (up to two retries), and record the outcome.
 */
export async function submitFeedbackReport({
  messages,
  description,
  surface,
  scope = 'session',
  backgroundTasks,
  signal,
}: {
  messages: Message[]
  description: string
  surface: FeedbackSurface
  scope?: FeedbackScope
  backgroundTasks?: BackgroundTasks
  signal?: AbortSignal
}): Promise<FeedbackReportResult> {
  const reportData = await buildFeedbackData({
    messages,
    description,
    surface,
    scope,
    backgroundTasks,
  })
  const lastAssistantMessageId = reportData.latestAssistantMessageId
  const initialResult = await submitFeedback(reportData, signal)
  let result = initialResult
  // How far the report was stripped to fit: 0 not at all, 1 without the
  // structured transcript fields, 2 without the raw transcript and debug log
  // too
  let stripLevel = 0
  if (!result.success && result.payloadTooLarge) {
    // Retry without the structured transcript fields, keeping the raw JSONL
    // and the debug log; if that is still too large, send the basic fields only
    const {
      transcript,
      subagentTranscripts,
      lastApiRequest,
      recentSessionTranscripts,
      rawTranscriptJsonl,
      debugLog,
      ...strippedReport
    } = reportData
    stripLevel = 1
    result = await submitFeedback(
      {
        ...strippedReport,
        transcript: [],
        ...(rawTranscriptJsonl && { rawTranscriptJsonl }),
        ...(debugLog && { debugLog }),
      },
      signal,
    )
    if (!result.success && result.payloadTooLarge) {
      stripLevel = 2
      result = await submitFeedback(
        { ...strippedReport, transcript: [] },
        signal,
      )
    }
  }

  if (result.success) {
    logEvent('tengu_bug_report_submitted', {
      surface:
        surface as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      // The first attempt was too large and the stripped retry succeeded
      retried_after_too_large: String(
        !initialResult.success && initialResult.payloadTooLarge === true,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      strip_level: String(
        stripLevel,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      feedback_id:
        result.feedbackId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      last_assistant_message_id:
        lastAssistantMessageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      last_assistant_api_message_id:
        reportData.latestAssistantAPIMessageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      last_interrupted_assistant_api_message_id:
        reportData.lastInterruptedAssistantAPIMessageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    // 1P-only: freeform text approved for BQ. Join on feedback_id.
    logEventTo1P('tengu_bug_report_description', {
      feedback_id:
        result.feedbackId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      description: redact(
        description,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    const retriedAfterTooLarge =
      !initialResult.success && initialResult.payloadTooLarge === true
    if (retriedAfterTooLarge) {
      logFeatureSad('feedback_submit', 'payload_stripped')
    } else {
      logFeatureOk('feedback_submit')
    }
    return {
      success: true,
      feedbackId: result.feedbackId,
      retriedAfterTooLarge,
    }
  }
  if (result.failureReason) {
    logFeatureBad('feedback_submit', result.failureReason)
    logEvent('tengu_bug_report_failed', {
      surface:
        surface as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      reason:
        result.failureReason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      status_code: String(
        result.statusCode ?? '',
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      first_attempt_too_large: String(
        !initialResult.success && initialResult.payloadTooLarge === true,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  }
  return {
    success: false,
    isZdrOrg: result.isZdrOrg,
    failureReason: result.failureReason,
    statusCode: result.statusCode,
  }
}

function getFeedbackBundleDir(): string {
  return join(getClaudeConfigHomeDir(), 'feedback-bundles')
}

export type FeedbackBundleResult = {
  success: boolean
  bundleId?: string
  zipPath?: string
  error?: string
}

/**
 * Write a feedback report into a local zip archive instead of uploading it, for
 * sessions that have no upload channel. Secrets are redacted field by field
 * before anything reaches the disk.
 */
export async function saveFeedbackBundle({
  messages,
  description,
  surface,
  scope = 'session',
  backgroundTasks,
}: {
  messages: Message[]
  description: string
  surface: FeedbackSurface
  scope?: FeedbackScope
  backgroundTasks?: BackgroundTasks
}): Promise<FeedbackBundleResult> {
  const now = new Date()
  const timestamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '-')
    .slice(0, 15)
  const bundleId = `cc-${timestamp}-${randomBytes(3).toString('hex')}`
  const bundleDir = getFeedbackBundleDir()
  const zipPath = join(bundleDir, `${bundleId}.zip`)
  try {
    const reportData = await buildFeedbackData({
      messages,
      description,
      surface,
      scope,
      backgroundTasks,
    })
    const redacted = redactObject(reportData)
    const body = buildChunkedContentPayload(
      redacted,
      FEEDBACK_ARRAY_FIELDS,
      FEEDBACK_RECORD_FIELDS,
    )
    await mkdir(bundleDir, { recursive: true, mode: 0o700 })
    const { Zip, ZipDeflate } = await import('fflate')
    const output = createWriteStream(zipPath, { mode: 0o600 })
    await new Promise<void>((resolve, reject) => {
      output.on('error', reject)
      const zip = new Zip((error, chunk, final) => {
        if (error) return output.destroy(), reject(error)
        if ((output.write(chunk), final)) output.end(() => resolve())
      })
      const entry = new ZipDeflate('feedback.json')
      zip.add(entry)
      entry.push(body, true)
      zip.end()
    })
    logFeatureOk('feedback_bundle')
    return { success: true, bundleId, zipPath }
  } catch (error) {
    await rm(zipPath, { force: true }).catch(() => {})
    logError(error)
    logFeatureBad('feedback_bundle', 'write_failed')
    return { success: false, error: errorMessage(error) }
  }
}
