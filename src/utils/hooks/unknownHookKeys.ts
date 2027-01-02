/**
 * The keys of a hook's JSON output that the output schema dropped.
 */
import { logForDebugging } from '../debug.js'

/**
 * Logs the top-level and `hookSpecificOutput` keys of `raw` that `parsed`, the
 * result of validating it, does not have.
 */
export function logUnrecognizedHookKeys(raw: unknown, parsed: unknown): void {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    !parsed ||
    typeof parsed !== 'object'
  ) {
    return
  }
  const unrecognized: string[] = []
  const knownKeys = new Set(Object.keys(parsed))
  for (const key of Object.keys(raw)) {
    if (!knownKeys.has(key)) unrecognized.push(key)
  }
  const rawOutput = (raw as { hookSpecificOutput?: unknown }).hookSpecificOutput
  const parsedOutput =
    'hookSpecificOutput' in parsed ? parsed.hookSpecificOutput : undefined
  if (
    rawOutput &&
    typeof rawOutput === 'object' &&
    !Array.isArray(rawOutput) &&
    parsedOutput &&
    typeof parsedOutput === 'object'
  ) {
    const knownOutputKeys = new Set(Object.keys(parsedOutput))
    for (const key of Object.keys(rawOutput)) {
      if (!knownOutputKeys.has(key)) {
        unrecognized.push(`hookSpecificOutput.${key}`)
      }
    }
  }
  if (unrecognized.length === 0) return
  const suggestion = unrecognized.includes('additionalContext')
    ? ' Did you mean hookSpecificOutput.additionalContext (with a hookEventName)?'
    : ''
  logForDebugging(
    `Hook JSON output had unrecognized keys (ignored): ${unrecognized.join(', ')}.${suggestion}`,
  )
}
