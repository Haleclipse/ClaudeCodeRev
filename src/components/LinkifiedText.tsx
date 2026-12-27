import * as React from 'react'
import { Link, Text } from '../ink.js'

// http(s) URLs, up to whitespace, quotes, angle brackets, a backslash, an
// ellipsis or a control character
const URL_PATTERN = /https?:\/\/[^\s"'<>\\…\x00-\x1f]+/g

const BRACKET_PAIRS: Record<string, string> = {
  ')': '(',
  ']': '[',
  '}': '{',
}

/**
 * Drop sentence punctuation and unmatched closing brackets from the end of a
 * matched URL.
 */
function trimUrlEnd(url: string): string {
  while (url.length > 0) {
    const last = url.at(-1)!
    if ('.,;:!?'.includes(last)) {
      url = url.slice(0, -1)
      continue
    }
    const open = BRACKET_PAIRS[last]
    if (!open) break
    let openCount = 0
    let closeCount = 0
    for (const char of url) {
      if (char === open) openCount++
      else if (char === last) closeCount++
    }
    if (closeCount > openCount) url = url.slice(0, -1)
    else break
  }
  return url
}

type Props = {
  children: string
  color?: React.ComponentProps<typeof Text>['color']
}

/** Text in which the http(s) URLs are terminal hyperlinks */
export function LinkifiedText({ children, color }: Props): React.ReactNode {
  const parts: React.ReactNode[] = []
  let end = 0
  for (const match of children.matchAll(URL_PATTERN)) {
    const url = trimUrlEnd(match[0])
    if (match.index > end) parts.push(children.slice(end, match.index))
    parts.push(
      <Link key={match.index} url={url}>
        {url}
      </Link>,
    )
    end = match.index + url.length
  }
  parts.push(children.slice(end))
  return <Text color={color}>{parts}</Text>
}
