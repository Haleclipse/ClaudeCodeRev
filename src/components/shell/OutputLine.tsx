import * as React from 'react'
import { useContext, useMemo } from 'react'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { OSC8_PREFIX } from '../../ink/screen.js'
import { Ansi, Text } from '../../ink.js'
import { createHyperlink } from '../../utils/hyperlink.js'
import { jsonParse, jsonStringify } from '../../utils/slowOperations.js'
import { renderTruncatedContent } from '../../utils/terminal.js'
import type { ThemeName } from '../../utils/theme.js'
import { useTheme } from '../design-system/ThemeProvider.js'
import { MessageResponse } from '../MessageResponse.js'
import { InVirtualListContext } from '../messageActions.js'
import { useExpandShellOutput } from './ExpandShellOutputContext.js'

export function tryFormatJson(line: string): string {
  try {
    const parsed = jsonParse(line)
    const stringified = jsonStringify(parsed)

    // Check if precision was lost during JSON round-trip
    // This happens when large integers exceed Number.MAX_SAFE_INTEGER
    // We normalize both strings by removing whitespace and unnecessary
    // escapes (\/ is valid but optional in JSON) for comparison
    const normalizedOriginal = line.replaceAll('\\/', '/').replace(/\s+/g, '')
    const normalizedStringified = stringified.replace(/\s+/g, '')

    if (normalizedOriginal !== normalizedStringified) {
      // Precision loss detected - return original line unformatted
      return line
    }

    return jsonStringify(parsed, null, 2)
  } catch {
    return line
  }
}

const MAX_JSON_FORMAT_LENGTH = 10_000

export function tryJsonFormatContent(content: string): string {
  if (content.length > MAX_JSON_FORMAT_LENGTH) {
    return content
  }
  const allLines = content.split('\n')
  return allLines.map(tryFormatJson).join('\n')
}

// Match http(s) URLs inside JSON string values. Conservative: no quotes,
// no whitespace, no trailing comma/brace that'd be JSON structure.
const URL_IN_JSON = /https?:\/\/[^\s"'<>\\\x00-\x1f]+/g

const MAX_LINKIFY_LENGTH = 100_000

export function linkifyUrlsInText(
  content: string,
  themeName: ThemeName,
): string {
  if (content.length > MAX_LINKIFY_LENGTH) return content
  const linkify = (text: string) =>
    text.replace(URL_IN_JSON, url =>
      createHyperlink(url, undefined, { themeName }),
    )
  if (!content.includes(OSC8_PREFIX)) return linkify(content)
  return content
    .split('\n')
    .map(line => (line.includes(OSC8_PREFIX) ? line : linkify(line)))
    .join('\n')
}

export function OutputLine({
  content,
  verbose,
  isError,
  isWarning,
}: {
  content: string
  verbose: boolean
  isError?: boolean
  isWarning?: boolean
}): React.ReactNode {
  const { columns } = useTerminalSize()
  const [theme] = useTheme()
  // Context-based expansion for latest user shell output (from ! commands)
  const expandShellOutput = useExpandShellOutput()
  const inVirtualList = useContext(InVirtualListContext)

  // Show full output if verbose mode OR if this is the latest user shell output
  const shouldShowFull = verbose || expandShellOutput

  const formatted = useMemo(
    () => linkifyUrlsInText(tryJsonFormatContent(content), theme),
    [content, theme],
  )

  const formattedContent = (() => {
    if (shouldShowFull) {
      return stripUnderlineAnsi(formatted)
    }
    return stripUnderlineAnsi(
      renderTruncatedContent(formatted, columns, inVirtualList),
    )
  })()

  const color = isError ? 'error' : isWarning ? 'warning' : undefined

  return (
    <MessageResponse>
      <Text color={color}>
        <Ansi>{formattedContent}</Ansi>
      </Text>
    </MessageResponse>
  )
}

/**
 * Underline ANSI codes in particular tend to leak out for some reason. I wasn't
 * able to figure out why, or why emitting a reset ANSI code wasn't enough to
 * prevent them from leaking. I also didn't want to strip all ANSI codes with
 * stripAnsi(), because we used to do that and people complained about losing
 * all formatting. So we just strip the underline ANSI codes specifically.
 */
export function stripUnderlineAnsi(content: string): string {
  return content.replace(
    // eslint-disable-next-line no-control-regex
    /\u001b\[([0-9]+;)*4(;[0-9]+)*m|\u001b\[4(;[0-9]+)*m|\u001b\[([0-9]+;)*4m/g,
    '',
  )
}
