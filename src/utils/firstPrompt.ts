/**
 * Pattern matching auto-generated or system messages that should be skipped
 * when looking for the first meaningful user prompt. Matches anything that
 * starts with a lowercase XML-like tag (IDE context, hook output, task
 * notifications, channel messages, etc.) or a synthetic interrupt marker.
 */
const SKIP_FIRST_PROMPT_PATTERN =
  /^(?:\s*<[a-z][\w-]*[\s>]|\[Request interrupted by user[^\]]*\])/

const COMMAND_NAME_RE = /<command-name>(.*?)<\/command-name>/

/**
 * Returns the prompt carried by one parsed transcript entry, or undefined when
 * the entry does not qualify. Slash-command names are not returned; the first
 * one seen is kept in `state.commandFallback`.
 */
export function extractFirstPromptFromEntry(
  entry: Record<string, unknown>,
  state: { commandFallback: string },
): string | undefined {
  if (entry.type !== 'user') return undefined
  if (entry.isMeta === true || entry.isCompactSummary === true) return undefined

  const message = entry.message as Record<string, unknown> | undefined
  if (!message) return undefined

  const content = message.content
  const texts: string[] = []
  if (typeof content === 'string') {
    texts.push(content)
  } else if (Array.isArray(content)) {
    for (const block of content as Record<string, unknown>[]) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'tool_result') return undefined
      if (block.type === 'text' && typeof block.text === 'string') {
        texts.push(block.text)
      }
    }
  }

  for (const raw of texts) {
    let result = raw.replaceAll('\n', ' ').trim()
    if (!result) continue

    // Skip slash-command messages but remember first as fallback
    const cmdMatch = COMMAND_NAME_RE.exec(result)
    if (cmdMatch) {
      if (!state.commandFallback) state.commandFallback = cmdMatch[1]!
      continue
    }

    // Format bash input with ! prefix before the generic XML skip
    const bashMatch = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(result)
    if (bashMatch) return `! ${bashMatch[1]!.trim()}`

    if (SKIP_FIRST_PROMPT_PATTERN.test(result)) continue

    if (result.length > 200) {
      result = result.slice(0, 200).trim() + '\u2026'
    }
    return result
  }
  return undefined
}
