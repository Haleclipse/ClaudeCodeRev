// Splits command text into tokens: whitespace, NEL (U+0085) included
export const PS_WHITESPACE_SPLIT_RE = /[\s\u0085]+/
const PS_LEADING_WHITESPACE_RE = /^[\s\u0085]+/
// A leading or trailing quote, smart quotes (U+2018-U+201F) included
const PS_SURROUNDING_QUOTES_RE = /^['"\u2018-\u201F]|['"\u2018-\u201F]$/g

/** Drops leading whitespace and any run of `<# ... #>` block comments. */
export function stripLeadingBlockComments(value: string): string {
  let rest = value.replace(PS_LEADING_WHITESPACE_RE, '')
  while (rest.startsWith('<#')) {
    const end = rest.indexOf('#>', 2)
    if (end < 0) break
    rest = rest.slice(end + 2).replace(PS_LEADING_WHITESPACE_RE, '')
  }
  return rest
}

/** Drops one leading and one trailing quote. */
export function stripSurroundingQuotes(value: string): string {
  return value.replace(PS_SURROUNDING_QUOTES_RE, '')
}
