import type { Attributes } from '@opentelemetry/api'
import { getEventLogger, getPromptId } from 'src/bootstrap/state.js'
import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import { classifyAxiosError, getErrnoCode } from '../errors.js'
import { getTelemetryAttributes } from '../telemetryAttributes.js'

// Monotonically increasing counter for ordering events within a session
let eventSequence = 0

// Track whether we've already warned about a null event logger to avoid spamming
let hasWarnedNoEventLogger = false

// Set while an internal_error event is being emitted, so that an error raised
// on the way does not report itself again
let isLoggingInternalError = false

function isUserPromptLoggingEnabled() {
  return isEnvTruthy(process.env.OTEL_LOG_USER_PROMPTS)
}

export function redactIfDisabled(content: string): string {
  return isUserPromptLoggingEnabled() ? content : '<REDACTED>'
}

export async function logOTelEvent(
  eventName: string,
  metadata: { [key: string]: string | number | boolean | undefined } = {},
): Promise<void> {
  const eventLogger = getEventLogger()
  if (!eventLogger) {
    if (!hasWarnedNoEventLogger) {
      hasWarnedNoEventLogger = true
      logForDebugging(
        `[3P telemetry] Event dropped (no event logger initialized): ${eventName}`,
        { level: 'warn' },
      )
    }
    return
  }

  // Skip logging in test environment
  if (process.env.NODE_ENV === 'test') {
    return
  }

  const attributes: Attributes = {
    ...getTelemetryAttributes(),
    'event.name': eventName,
    'event.timestamp': new Date().toISOString(),
    'event.sequence': eventSequence++,
  }

  // Add prompt ID to events (but not metrics, where it would cause unbounded cardinality)
  const promptId = getPromptId()
  if (promptId) {
    attributes['prompt.id'] = promptId
  }

  // Workspace directory from the desktop app (host path). Events only —
  // filesystem paths are too high-cardinality for metric dimensions, and
  // the BQ metrics pipeline must never see them.
  const workspaceDir = process.env.CLAUDE_CODE_WORKSPACE_HOST_PATHS
  if (workspaceDir) {
    attributes['workspace.host_paths'] = workspaceDir.split('|')
  }

  // Add metadata as attributes; numbers stay numbers
  for (const [key, value] of Object.entries(metadata)) {
    if (value !== undefined) {
      attributes[key] = value
    }
  }

  // Emit log record as an event
  const now = new Date()
  eventLogger.emit({
    timestamp: now,
    observedTimestamp: now,
    body: `claude_code.${eventName}`,
    attributes,
  })
}

/**
 * OTel "permission_mode_changed" event: from_mode, to_mode, and the trigger
 * when known. Nothing is emitted when the mode does not change.
 */
export function logPermissionModeChanged(params: {
  from: string
  to: string
  trigger?: string
}): void {
  if (params.from === params.to) return
  void logOTelEvent('permission_mode_changed', {
    from_mode: params.from,
    to_mode: params.to,
    ...(params.trigger && { trigger: params.trigger }),
  })
}

/**
 * OTel "compaction" event: trigger, success, duration_ms, and pre_tokens /
 * post_tokens / error when present.
 */
export function logCompactionOtelEvent(params: {
  trigger: string
  success: boolean
  durationMs: number
  preTokens?: number
  postTokens?: number
  error?: string
}): void {
  void logOTelEvent('compaction', {
    trigger: params.trigger,
    success: String(params.success),
    duration_ms: String(Math.round(params.durationMs)),
    ...(params.preTokens !== undefined && {
      pre_tokens: String(params.preTokens),
    }),
    ...(params.postTokens !== undefined && {
      post_tokens: String(params.postTokens),
    }),
    ...(params.error && { error: params.error }),
  })
}

/**
 * OTel "internal_error" event: the error's class name, plus its code when it
 * looks like an errno constant. Messages and stacks are not included.
 */
export function logInternalError(error: Error): void {
  if (isLoggingInternalError) return
  isLoggingInternalError = true
  try {
    const errorName =
      error.name !== 'Error' ? error.name : error.constructor?.name || 'Error'
    const code = getErrnoCode(error)
    void logOTelEvent('internal_error', {
      error_name: errorName,
      error_code: code && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : undefined,
    })
  } finally {
    isLoggingInternalError = false
  }
}

/**
 * OTel "at_mention" event: what an @-mention pointed at and whether it
 * resolved.
 */
export function logAtMentionEvent(params: {
  mentionType: 'file' | 'directory' | 'agent' | 'mcp_resource'
  success: boolean
}): void {
  void logOTelEvent('at_mention', {
    mention_type: params.mentionType,
    success: String(params.success),
  })
}

/**
 * OTel "auth" event for login and logout.
 */
export function logAuthEvent(params: {
  action: 'login' | 'logout'
  success: boolean
  authMethod: string
  error?: unknown
}): void {
  const classified =
    params.error !== undefined ? classifyAxiosError(params.error) : null
  void logOTelEvent('auth', {
    action: params.action,
    success: String(params.success),
    auth_method: params.authMethod,
    ...(classified && {
      error_category: classified.kind,
      ...(classified.status !== undefined && {
        status_code: String(classified.status),
      }),
    }),
  })
}
