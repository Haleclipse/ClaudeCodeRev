import { createHash } from 'crypto'
import { shutdownDatadog } from '../services/analytics/datadog.js'
import { shutdown1PEventLogging } from '../services/analytics/firstPartyEventLogger.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEventAsync,
} from '../services/analytics/index.js'
import { logForDebugging } from './debug.js'
import { errorMessage } from './errors.js'

function hash12(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12)
}

/**
 * Replaces URLs, email addresses, secret-looking keys, filesystem paths, UUIDs
 * / long hex strings, base64 runs, IPv4 addresses and long digit runs with
 * placeholders, after truncating to 500 characters.
 */
function scrubErrorMessage(text: string): string {
  return text
    .slice(0, 500)
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/\b[\w.+-]+@[\w.-]+\.\w{2,}\b/g, '<email>')
    .replace(
      /\b(?:sk-ant|sk|pk|ghp|gho|ghs|ghu|github_pat|xox[bpoars])[-_][\w-]{8,}\b/gi,
      '<key>',
    )
    .replace(/[A-Za-z]:\\[^\s"']*/g, '<path>')
    .replace(/\\\\[^\s"']+/g, '<path>')
    .replace(/(?:[^\s"'\\]+\\){2,}[^\s"']+/g, '<path>')
    .replace(/(?:\/[^\s"':]+){2,}/g, '<path>')
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      '<id>',
    )
    .replace(/\b[0-9a-fA-F]{16,}\b/g, '<id>')
    .replace(/\b[A-Za-z0-9+/]{32,}={0,2}/g, '<b64>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>')
    .replace(/\b\d{4,}\b/g, '<num>')
}

/**
 * Function names from the first `max` stack frames of the first 4000
 * characters of a stack; frames whose name contains a path separator or a
 * `:<digit>` are skipped. topFrame is the first frame location found, as
 * file:line:column without directories.
 */
function extractStackFrameNames(
  stack: string,
  max = 5,
): { names: string[]; topFrame: string | undefined } {
  const names: string[] = []
  let topFrame: string | undefined
  for (const line of stack.slice(0, 4000).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('at ')) continue
    const frame = trimmed.slice(3)
    const paren = frame.indexOf(' (')
    if (topFrame === undefined) {
      const location = paren !== -1 ? frame.slice(paren + 2, -1) : frame
      const match = location.match(/([^/\\]+:\d+:\d+)\)?$/)
      if (match) topFrame = match[1]
    }
    let name = paren !== -1 ? frame.slice(0, paren) : frame
    name = name.replace(/^async\s+/, '').replace(/^new\s+/, '')
    if (name.includes('/') || name.includes('\\') || /:\d/.test(name)) continue
    if (name) names.push(name)
    if (names.length >= max) break
  }
  return { names, topFrame }
}

function safeString(value: unknown): string {
  try {
    return String(value)
  } catch {
    return '[unstringifiable]'
  }
}

type FingerprintFields = Record<
  string,
  AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
>

/**
 * Hashed identifying fields for an uncaught error or unhandled rejection:
 * error_message_hash always, plus error_code, error_constructor,
 * error_stack_hash and error_top_frame when available. Returns {} if anything
 * throws.
 */
export function getErrorFingerprintFields(err: unknown): FingerprintFields {
  try {
    const message = safeString(err instanceof Error ? err.message : err)
    const fields: Record<string, string> = {
      error_message_hash: hash12(scrubErrorMessage(message)),
    }
    const code = (err as { code?: unknown } | null | undefined)?.code
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code)) {
      fields.error_code = code
    }
    if (err instanceof Error) {
      const constructorName = err.constructor?.name
      if (typeof constructorName === 'string') {
        fields.error_constructor = constructorName
      }
      if (typeof err.stack === 'string') {
        const { names, topFrame } = extractStackFrameNames(err.stack)
        if (names.length > 0) {
          fields.error_stack_hash = hash12(names.join('|'))
        }
        if (topFrame !== undefined) fields.error_top_frame = topFrame
      }
    }
    return fields as FingerprintFields
  } catch {
    return {}
  }
}

/**
 * Reports an error caught by a React error boundary: logs it, then sends
 * tengu_uncaught_exception with the fingerprint fields and a hash of the
 * component stack, and shuts down the 1P and Datadog exporters.
 */
export function reportRenderError(
  error: unknown,
  errorInfo?: { componentStack?: string | null },
): void {
  const errorName = error instanceof Error ? error.name : 'unknown'
  try {
    logForDebugging(
      `[reportRenderError] React boundary caught ${errorName}: ${errorMessage(error)}`,
      { level: 'error' },
    )
  } catch {}

  const componentStack = errorInfo?.componentStack
  void (async () => {
    try {
      await logEventAsync('tengu_uncaught_exception', {
        error_name:
          errorName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ...getErrorFingerprintFields(error),
        source:
          'react_render' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ...(componentStack && {
          error_component_stack_hash: hash12(
            componentStack,
          ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
      })
      await Promise.all([shutdown1PEventLogging(), shutdownDatadog()])
    } catch {}
  })()
}
