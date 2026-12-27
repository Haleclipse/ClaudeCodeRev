import { type RefObject, useEffect, useRef, useState } from 'react'
import type { DOMElement } from '../../ink/dom.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { useHasFocus } from '../../ink/hooks/use-has-focus.js'
import { clamp } from '../../ink/layout/geometry.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'

type ListCursorOptions = {
  /** Number of items in the list. */
  count: number
  /** Number of items shown at once. */
  visibleCount: number
  /** Element holding the list; the select keys work while it has focus. */
  containerRef: RefObject<DOMElement | null>
  isDisabled?: boolean
  onAccept?: (index: number) => void
  onRowKeyDown?: (event: KeyboardEvent, index: number) => void
  onCursorChange?: (index: number) => void
  /** What moving past either end does. */
  edge?: 'clamp' | 'wrap'
}

/**
 * Cursor, select keys and visible window of a list. Spread `bind` onto the
 * container element.
 */
export function useListCursor({
  count,
  visibleCount,
  containerRef,
  isDisabled = false,
  onAccept,
  onRowKeyDown,
  onCursorChange,
  edge = 'clamp',
}: ListCursorOptions) {
  const [rawCursor, setRawCursor] = useState(0)
  const hasFocus = useHasFocus(containerRef)
  const lastIndex = Math.max(0, count - 1)
  const cursor = clamp(rawCursor, 0, lastIndex)

  function move(delta: number) {
    setRawCursor(index => {
      const current = clamp(index, 0, lastIndex)
      const next = current + delta
      if (edge === 'wrap' && count > 0) return ((next % count) + count) % count
      return clamp(next, 0, lastIndex)
    })
  }

  useEffect(() => {
    if (rawCursor !== cursor) setRawCursor(cursor)
  }, [rawCursor, cursor])

  const onCursorChangeRef = useRef(onCursorChange)
  onCursorChangeRef.current = onCursorChange
  const notifiedRef = useRef<number | null>(null)
  useEffect(() => {
    if (count === 0) {
      notifiedRef.current = null
      return
    }
    if (notifiedRef.current !== cursor) {
      notifiedRef.current = cursor
      onCursorChangeRef.current?.(cursor)
    }
  }, [cursor, count])

  useKeybindings(
    {
      'select:next': () => move(1),
      'select:previous': () => move(-1),
      'select:pageDown': () => move(visibleCount),
      'select:pageUp': () => move(-visibleCount),
      'select:first': () => setRawCursor(0),
      'select:last': () => setRawCursor(lastIndex),
    },
    { context: 'Select', isActive: hasFocus && !isDisabled && count > 0 },
  )

  function handleKeyDown(event: KeyboardEvent) {
    if (isDisabled || count === 0) return
    if (event.key === 'return' && onAccept) {
      onAccept(cursor)
      event.preventDefault()
      event.stopImmediatePropagation()
      return
    }
    onRowKeyDown?.(event, cursor)
  }

  const windowStart = clamp(
    cursor - visibleCount + 1,
    0,
    Math.max(0, count - visibleCount),
  )
  const windowEnd = Math.min(windowStart + visibleCount, count)

  return {
    cursor,
    windowStart,
    windowEnd,
    moreAbove: windowStart,
    moreBelow: count - windowEnd,
    isCursor: (index: number) => index === cursor && count > 0,
    hasFocus,
    setCursor: (index: number) => setRawCursor(clamp(index, 0, lastIndex)),
    bind: {
      tabIndex: 0,
      onKeyDown: handleKeyDown,
    },
  }
}
