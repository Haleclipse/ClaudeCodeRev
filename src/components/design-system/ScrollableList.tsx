import * as React from 'react'
import {
  Children,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useRef,
} from 'react'
import { DOWN_ARROW, UP_ARROW } from '../../constants/figures.js'
import type { DOMElement } from '../../ink/dom.js'
import { useKeepFocus } from '../../ink/hooks/use-keep-focus.js'
import { Box, Text } from '../../ink.js'
import { ListItem } from './ListItem.js'
import { useListCursor } from './useListCursor.js'

const FocusContext = createContext(false)

/** Whether the enclosing list item is the focused one. */
export function useIsListItemFocused(): boolean {
  return useContext(FocusContext)
}

type ListProps = {
  children: React.ReactNode
  /** Number of items shown at once. */
  visibleCount: number
  onSelect?: (index: number) => void
  onFocus?: (index: number) => void
  isDisabled?: boolean
  /** Whether moving past either end jumps to the other. */
  wrap?: boolean
  /** Arrow glyphs on the edge items, or "N more above/below" lines. */
  overflowHint?: 'glyph' | 'count'
  emptyMessage?: string
}

function List({
  children,
  visibleCount,
  onSelect,
  onFocus,
  isDisabled = false,
  wrap = false,
  overflowHint = 'glyph',
  emptyMessage,
}: ListProps): React.ReactNode {
  'use no memo'
  const ref = useRef<DOMElement>(null)
  const items = Children.toArray(children)
  const count = items.length
  const list = useListCursor({
    count,
    visibleCount,
    containerRef: ref,
    isDisabled,
    edge: wrap ? 'wrap' : 'clamp',
    onAccept: onSelect,
  })

  const onFocusRef = useRef(onFocus)
  onFocusRef.current = onFocus
  useEffect(() => {
    if (count > 0) onFocusRef.current?.(list.cursor)
  }, [list.cursor, count])

  useKeepFocus(ref, !isDisabled)

  if (count === 0) {
    return (
      <Box ref={ref} flexDirection="column" tabIndex={0}>
        {emptyMessage && <Text dimColor>{emptyMessage}</Text>}
      </Box>
    )
  }

  // A one-item window has no room for both arrows.
  const hintStyle =
    overflowHint === 'glyph' && visibleCount === 1 ? 'count' : overflowHint
  const visible = items.slice(list.windowStart, list.windowEnd)

  return (
    <Box ref={ref} flexDirection="column" {...list.bind}>
      {hintStyle === 'count' && list.moreAbove > 0 && (
        <Box paddingLeft={2}>
          <Text dimColor>
            {UP_ARROW} {list.moreAbove} more above
          </Text>
        </Box>
      )}
      {visible.map((child, i) => {
        const index = list.windowStart + i
        const isFocused = list.isCursor(index)
        const isFirstWithMore = i === 0 && list.moreAbove > 0
        const isLastWithMore = i === visible.length - 1 && list.moreBelow > 0
        return (
          <FocusContext.Provider
            key={isValidElement(child) ? (child.key ?? index) : index}
            value={isFocused}
          >
            <ListItem
              isFocused={isFocused}
              showScrollUp={hintStyle === 'glyph' && isFirstWithMore}
              showScrollDown={hintStyle === 'glyph' && isLastWithMore}
              styled={false}
            >
              {child}
            </ListItem>
          </FocusContext.Provider>
        )
      })}
      {hintStyle === 'count' && list.moreBelow > 0 && (
        <Box paddingLeft={2}>
          <Text dimColor>
            {DOWN_ARROW} {list.moreBelow} more below
          </Text>
        </Box>
      )}
    </Box>
  )
}

function Item({ children }: { children: React.ReactNode }): React.ReactNode {
  return <>{children}</>
}

export const ScrollableList = Object.assign(List, { Item })
