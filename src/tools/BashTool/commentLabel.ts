/**
 * If the first line of a bash command is a `# comment` (not a `#!` shebang)
 * and every later line is blank or another comment, return the first line's
 * text stripped of the `#` prefix, unless it is empty or contains control
 * characters. Otherwise undefined.
 *
 * Under fullscreen mode this is the non-verbose tool-use label AND the
 * collapse-group ⎿ hint — it's what Claude wrote for the human to read.
 */
export function extractBashCommentLabel(command: string): string | undefined {
  const nl = command.indexOf('\n')
  const firstLine = (nl === -1 ? command : command.slice(0, nl)).trim()
  if (!firstLine.startsWith('#') || firstLine.startsWith('#!')) return undefined
  if (nl !== -1 && hasNonCommentLine(command.slice(nl + 1))) return undefined
  const label = firstLine.replace(/^#+\s*/, '')
  if (!label || hasControlChars(label)) return undefined
  return label
}

function hasNonCommentLine(text: string): boolean {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    if (trimmed.startsWith('#')) continue
    return true
  }
  return false
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 32 || (code >= 127 && code <= 159)) return true
  }
  return false
}
