import React from 'react'
import { SEARCH_ICON } from '../constants/figures.js'
import type { ClickEvent } from '../ink/events/click-event.js'
import { stringWidth } from '../ink/stringWidth.js'
import { Box, Text } from '../ink.js'
import { Cursor } from '../utils/Cursor.js'
import type { Theme } from '../utils/theme.js'

type Props = {
  query: string
  placeholder?: string
  isFocused: boolean
  isTerminalFocused: boolean
  prefix?: string
  width?: number | string
  cursorOffset?: number
  borderless?: boolean
  /** [start, end) ranges of the query to color (e.g. recognized tokens) */
  highlights?: ReadonlyArray<readonly [number, number]>
  /** [start, end) range of the query to dim */
  dimRange?: readonly [number, number]
  /** Drawn at the cursor in place of the inverted character */
  cursorChar?: React.ReactNode
  /** Render the prefix dimmed even while focused */
  prefixDim?: boolean
  /** Theme color of the prefix */
  prefixColor?: keyof Theme
  /** Makes the query clickable: receives the offset under the click */
  onCursorOffsetChange?: (offset: number) => void
  /** Called for a click while the box is not focused */
  onFocus?: () => void
}

export function SearchBox({
  query,
  placeholder = 'Search…',
  isFocused,
  isTerminalFocused,
  prefix = SEARCH_ICON,
  width,
  cursorOffset,
  borderless = false,
  highlights = [],
  dimRange,
  cursorChar,
  prefixDim = false,
  prefixColor,
  onCursorOffsetChange,
  onFocus,
}: Props): React.ReactNode {
  const offset = cursorOffset ?? query.length
  const handleClick = onCursorOffsetChange || onFocus
    ? (e: ClickEvent) => {
        if (!isFocused) {
          onFocus?.()
          return
        }
        if (!query || !onCursorOffsetChange) return
        // The query starts after the border and padding, and on its first
        // line after the prefix and a space
        const leftInset = borderless ? 0 : 2
        const line = e.localRow - (borderless ? 0 : 1)
        if (line < 0) return
        const prefixWidth = line === 0 ? stringWidth(prefix) + 1 : 0
        const column = Math.max(0, e.localCol - leftInset - prefixWidth)
        const cursor = Cursor.fromText(query, Number.MAX_SAFE_INTEGER, 0)
        onCursorOffsetChange(
          cursor.measuredText.getOffsetFromPosition({ line, column }),
        )
      }
    : undefined

  return (
    <Box
      flexShrink={0}
      borderStyle={borderless ? undefined : 'round'}
      borderColor={isFocused ? 'suggestion' : undefined}
      borderDimColor={!isFocused}
      paddingX={borderless ? 0 : 1}
      width={width}
      onClick={handleClick}
    >
      <Text dimColor={!isFocused}>
        <Text dimColor={prefixDim} color={prefixColor}>
          {prefix}
        </Text>{' '}
        {isFocused ? (
          query ? (
            renderHighlightedQuery(
              query,
              highlights,
              dimRange,
              isTerminalFocused ? offset : -1,
              cursorChar,
            )
          ) : isTerminalFocused ? (
            <>
              {cursorChar ?? <Text inverse>{placeholder.charAt(0)}</Text>}
              <Text dimColor>
                {cursorChar ? placeholder : placeholder.slice(1)}
              </Text>
            </>
          ) : (
            <Text dimColor>{placeholder}</Text>
          )
        ) : query ? (
          <Text>{query}</Text>
        ) : (
          <Text>{placeholder}</Text>
        )}
      </Text>
    </Box>
  )
}

/**
 * Render the query split at highlight-range, dim-range and cursor boundaries:
 * chars inside any [start, end) highlight range are colored and those inside
 * `dimRange` are dimmed; the char at `cursor` is inverse-video (pass -1 for no
 * cursor), or replaced by `cursorChar` when given. A cursor at the end renders
 * as a trailing inverse space, and one on a newline as a space before it.
 */
function renderHighlightedQuery(
  query: string,
  highlights: ReadonlyArray<readonly [number, number]>,
  dimRange: readonly [number, number] | undefined,
  cursor: number,
  cursorChar: React.ReactNode,
): React.ReactNode {
  const isHighlighted = (i: number) =>
    highlights.some(([start, end]) => i >= start && i < end)
  const isDimmed = (i: number) =>
    !!dimRange && i >= dimRange[0] && i < dimRange[1]
  const boundaries = new Set([0, query.length])
  for (const [start, end] of highlights) {
    boundaries.add(start)
    boundaries.add(end)
  }
  if (dimRange) {
    boundaries.add(dimRange[0])
    boundaries.add(dimRange[1])
  }
  if (cursor >= 0) {
    boundaries.add(cursor)
    boundaries.add(cursor + 1)
  }
  const points = [...boundaries].sort((a, b) => a - b)
  const segments: React.ReactNode[] = []
  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i]!
    const end = points[i + 1]!
    const text = start < query.length ? query.slice(start, end) : ' '
    if (!text) continue
    const isCursor = start === cursor,
      onNewline = isCursor && text === '\n'
    segments.push(
      isCursor && cursorChar ? (
        <Text key={start}>
          {cursorChar}
          {onNewline ? '\n' : null}
        </Text>
      ) : (
        <Text
          key={start}
          color={isHighlighted(start) ? 'suggestion' : undefined}
          dimColor={isDimmed(start)}
          inverse={isCursor}
        >
          {onNewline ? ' \n' : text}
        </Text>
      ),
    )
  }
  return segments
}
