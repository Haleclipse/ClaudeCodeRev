import { redactSecrets } from '../services/teamMemorySync/secretScanner.js'
import { jsonStringify } from './slowOperations.js'

const SENSITIVE_KEY_PATTERN =
  /api[_-]?key|secret|token|password|passwd|credential|bearer|authorization|auth[_-]?header|cookie|session[_-]?(id|key)|connection[_-]?string|private[_-]?key|client[_-]?secret/i

function redactSensitiveKeys(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    result[key] = SENSITIVE_KEY_PATTERN.test(key) ? '[REDACTED]' : value
  }
  return result
}

export function summarizeToolInput(
  input: Record<string, unknown>,
  maxLength = 200,
): string {
  const redacted = redactSecrets(jsonStringify(redactSensitiveKeys(input)))
  return redacted.length > maxLength
    ? redacted.slice(0, maxLength - 3) + '...'
    : redacted
}
