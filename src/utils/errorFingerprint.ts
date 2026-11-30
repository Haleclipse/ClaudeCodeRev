import { createHash } from 'crypto'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../services/analytics/index.js'

function hash12(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12)
}

/**
 * Replaces URLs, filesystem paths, UUIDs / long hex strings and long digit
 * runs with placeholders, after truncating to 500 characters.
 */
function scrubErrorMessage(text: string): string {
  return text
    .slice(0, 500)
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/[A-Za-z]:\\[^\s"']*/g, '<path>')
    .replace(/\\\\[^\s"']+/g, '<path>')
    .replace(/(?:[^\s"'\\]+\\){2,}[^\s"']+/g, '<path>')
    .replace(/(?:\/[^\s"':]+){2,}/g, '<path>')
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      '<id>',
    )
    .replace(/\b[0-9a-fA-F]{16,}\b/g, '<id>')
    .replace(/\b\d{4,}\b/g, '<num>')
}

/**
 * Function names from the first `max` stack frames of the first 4000
 * characters of a stack; frames whose name contains a path separator or a
 * `:<digit>` are skipped.
 */
function extractStackFrameNames(stack: string, max = 5): string[] {
  const names: string[] = []
  for (const line of stack.slice(0, 4000).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('at ')) continue
    let name = trimmed.slice(3)
    const paren = name.indexOf(' (')
    if (paren !== -1) name = name.slice(0, paren)
    name = name.replace(/^async\s+/, '').replace(/^new\s+/, '')
    if (name.includes('/') || name.includes('\\') || /:\d/.test(name)) continue
    if (name) names.push(name)
    if (names.length >= max) break
  }
  return names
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
 * error_message_hash always, plus error_code, error_constructor and
 * error_stack_hash when available. Returns {} if anything throws.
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
        const frames = extractStackFrameNames(err.stack)
        if (frames.length > 0) {
          fields.error_stack_hash = hash12(frames.join('|'))
        }
      }
    }
    return fields as FingerprintFields
  } catch {
    return {}
  }
}
