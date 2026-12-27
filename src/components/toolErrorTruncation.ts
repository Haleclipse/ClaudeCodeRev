import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/messages/messages.mjs'

/** Lines of a failed tool result shown until it is expanded. */
export const MAX_RENDERED_LINES = 10

/**
 * Whether a failed tool result is taller than its collapsed view: more than
 * MAX_RENDERED_LINES lines, with each content block counting as at least one.
 */
export function isToolErrorTruncated(
  content: ToolResultBlockParam['content'],
): boolean {
  if (typeof content === 'string') {
    return hasMoreNewlinesThan(content, MAX_RENDERED_LINES - 1)
  }
  if (!Array.isArray(content)) return false
  let lines = 0
  for (const block of content) {
    lines += 1
    if (lines > MAX_RENDERED_LINES) return true
    if (block.type !== 'text') continue
    const text = block.text
    let from = 0
    while (lines <= MAX_RENDERED_LINES) {
      from = text.indexOf('\n', from)
      if (from === -1) break
      from++
      lines++
    }
    if (lines > MAX_RENDERED_LINES) return true
  }
  return false
}

/** Whether `text` has more than `max` line breaks. */
function hasMoreNewlinesThan(text: string, max: number): boolean {
  let from = 0
  for (let i = 0; i <= max; i++) {
    from = text.indexOf('\n', from)
    if (from === -1) return false
    from++
  }
  return true
}
