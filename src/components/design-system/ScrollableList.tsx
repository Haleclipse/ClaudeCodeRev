import * as React from 'react'
import {
  Children,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react'
import { DOWN_ARROW, UP_ARROW } from '../../constants/figures.js'
import type { DOMElement } from '../../ink/dom.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { useKeepFocus } from '../../ink/hooks/use-keep-focus.js'
import { clamp } from '../../ink/layout/geometry.js'
import { Box, Text } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import { ListItem } from './ListItem.js'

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
  const [focusedIndex, setFocusedIndex] = useState(0)
  const ref = useRef<DOMElement>(null)
  const items = Children.toArray(children)
  const count = items.length
  const lastIndex = count - 1
  const move = (delta: number) => {
    setFocusedIndex(index => {
      const next = index + delta
      if (wrap) return ((next % count) + count) % count
      return clamp(next, 0, lastIndex)
    })
  }

  useKeybindings(
    {
      'select:next': () => move(1),
      'select:previous': () => move(-1),
      'select:pageDown': () => move(visibleCount),
      'select:pageUp': () => move(-visibleCount),
      'select:first': () => setFocusedIndex(0),
      'select:last': () => setFocusedIndex(lastIndex),
    },
    { context: 'Select', isActive: !isDisabled && count > 0 },
  )

  const handleKeyDown = (event: KeyboardEvent) => {
    if (isDisabled || count === 0) return
    if (event.key === 'return' && onSelect) {
      onSelect(focusedIndex)
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  }

  useKeepFocus(ref, !isDisabled)

  useEffect(() => {
    setFocusedIndex(index => clamp(index, 0, Math.max(0, count - 1)))
  }, [count])

  const onFocusRef = useRef(onFocus)
  onFocusRef.current = onFocus
  useEffect(() => {
    if (count > 0) onFocusRef.current?.(focusedIndex)
  }, [focusedIndex, count])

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
  const offset = clamp(
    focusedIndex - visibleCount + 1,
    0,
    Math.max(0, count - visibleCount),
  )
  const visible = items.slice(offset, offset + visibleCount)
  const above = offset
  const below = count - (offset + visible.length)

  return (
    <Box
      ref={ref}
      flexDirection="column"
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      {hintStyle === 'count' && above > 0 && (
        <Box paddingLeft={2}>
          <Text dimColor>
            {UP_ARROW} {above} more above
          </Text>
        </Box>
      )}
      {visible.map((child, i) => {
        const index = offset + i
        const isFocused = index === focusedIndex
        const isFirstWithMore = i === 0 && above > 0
        const isLastWithMore = i === visible.length - 1 && below > 0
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
      {hintStyle === 'count' && below > 0 && (
        <Box paddingLeft={2}>
          <Text dimColor>
            {DOWN_ARROW} {below} more below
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
