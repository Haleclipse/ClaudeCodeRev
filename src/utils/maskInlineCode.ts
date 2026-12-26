/**
 * Blanks the content of single-line inline code spans, keeping the text's
 * length, so that a scan for !`command` doesn't pair backticks across spans.
 * Spans whose opening backtick follows `!` or another backtick are kept.
 */
export function maskInlineCode(text: string): string {
  return text.replace(/`[^`\n]+`/g, (span, offset: number) => {
    const prev = text[offset - 1]
    return prev === '!' || prev === '`'
      ? span
      : '`' + ' '.repeat(span.length - 2) + '`'
  })
}
