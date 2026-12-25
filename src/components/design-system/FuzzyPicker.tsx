import * as React from 'react'
import { useEffect, useState } from 'react'
import { useSearchInput } from '../../hooks/useSearchInput.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import type { WheelEvent } from '../../ink/events/wheel-event.js'
import { clamp } from '../../ink/layout/geometry.js'
import { Box, Text, useTerminalFocus } from '../../ink.js'
import { SearchBox } from '../SearchBox.js'
import { Byline } from './Byline.js'
import { EmptyState } from './EmptyState.js'
import { KeyboardShortcutHint } from './KeyboardShortcutHint.js'
import { ListItem } from './ListItem.js'
import { Pane } from './Pane.js'

type PickerAction<T> = {
  /** Hint label shown in the byline, e.g. "mention" → "Tab to mention". */
  action: string
  handler: (item: T) => void
}

type Props<T> = {
  title: React.ReactNode
  placeholder?: string
  initialQuery?: string
  items: readonly T[]
  getKey: (item: T) => string
  /** Keep to one line — preview handles overflow. */
  renderItem: (
    item: T,
    isFocused: boolean,
    isMarked: boolean,
  ) => React.ReactNode
  renderPreview?: (item: T) => React.ReactNode
  /** 'right' keeps hints stable (no bounce), but needs width. */
  previewPosition?: 'bottom' | 'right'
  visibleCount?: number
  /**
   * 'up' puts items[0] at the bottom next to the input (atuin-style). Arrows
   * always match screen direction — ↑ walks visually up regardless.
   */
  direction?: 'down' | 'up'
  /** Caller owns filtering: re-filter on each call and pass new items. */
  onQueryChange: (query: string) => void
  /** Enter key. Primary action. */
  onSelect: (item: T) => void
  /**
   * Makes Tab (or a click, once something is marked) toggle a mark on items;
   * Enter then accepts all marked items.
   */
  onSelectMany?: (items: T[]) => void
  /**
   * Tab key. If provided, Tab no longer aliases Enter — it gets its own
   * handler and hint. Shift+Tab falls through to this if onShiftTab is unset.
   */
  onTab?: PickerAction<T>
  /** Shift+Tab key. Gets its own hint. */
  onShiftTab?: PickerAction<T>
  /**
   * Fires when the focused item changes (via arrows or when items reset).
   * Useful for async preview loading — keeps I/O out of renderPreview.
   */
  onFocus?: (item: T | undefined) => void
  onCancel: () => void
  /** Moves focus and window back to the top whenever it changes. */
  resetKey?: string
  /** Shown when items is empty. Caller bakes loading/searching state into this. */
  emptyMessage?: string | ((query: string) => string)
  /**
   * Status line below the list, e.g. "500+ matches" or "42 matches…".
   * Caller decides when to show it — pass undefined to hide.
   */
  matchLabel?: string
  selectAction?: string
  cancelAction?: string
  extraHints?: React.ReactNode
}

const DEFAULT_VISIBLE = 8
// Pane (paddingTop + Divider) + title + 3 gaps + SearchBox (rounded border = 3
// rows) + hints. matchLabel adds +1 when present, accounted for separately.
const CHROME_ROWS = 10
const MIN_VISIBLE = 2

export function FuzzyPicker<T>({
  title,
  placeholder = 'Type to search…',
  initialQuery,
  items,
  getKey,
  renderItem,
  renderPreview,
  previewPosition = 'bottom',
  visibleCount: requestedVisible = DEFAULT_VISIBLE,
  direction = 'down',
  onQueryChange,
  onSelect,
  onSelectMany,
  onTab,
  onShiftTab,
  onFocus,
  onCancel,
  resetKey,
  emptyMessage = 'No results',
  matchLabel,
  selectAction = 'select',
  cancelAction = 'cancel',
  extraHints,
}: Props<T>): React.ReactNode {
  'use no memo'
  const isTerminalFocused = useTerminalFocus()
  const { rows, columns } = useTerminalSize()
  // The focused item and the first visible one move independently: the wheel
  // scrolls the window without moving focus.
  const [cursor, setCursor] = useState({ focus: 0, window: 0 })
  const { focus: focusedIndex, window: windowStart } = cursor
  const [hovered, setHovered] = useState<T | undefined>(undefined)
  const [marked, setMarked] = useState(new Map<string, T>())
  const multiSelect = onSelectMany !== undefined
  const hasStatusLine = Boolean(matchLabel) || multiSelect

  // Cap visibleCount so the picker never exceeds the terminal height. When it
  // overflows, each re-render (arrow key, ctrl+p) mis-positions the cursor-up
  // by the overflow amount and a previously-drawn line flashes blank.
  const visibleCount = Math.max(
    MIN_VISIBLE,
    Math.min(requestedVisible, rows - CHROME_ROWS - (hasStatusLine ? 1 : 0)),
  )

  // Full hint row with onTab+onShiftTab is ~100 chars and wraps inconsistently
  // below that. Compact mode drops shift+tab and shortens labels.
  const compact = columns < 120
  const maxWindow = Math.max(0, items.length - visibleCount)

  const step = (delta: number) => {
    setHovered(undefined)
    setCursor(({ focus, window }) => {
      const next = clamp(focus + delta, 0, items.length - 1)
      return {
        focus: next,
        window:
          next < window
            ? next
            : next >= window + visibleCount
              ? next - visibleCount + 1
              : window,
      }
    })
  }

  const toggleMark = (item: T | undefined) => {
    if (item === undefined) return
    const key = getKey(item)
    setMarked(previous => {
      const next = new Map(previous)
      if (next.has(key)) next.delete(key)
      else next.set(key, item)
      return next
    })
  }

  const scrollWindow = (delta: number) => {
    setCursor(previous => ({
      ...previous,
      window: clamp(previous.window + delta, 0, maxWindow),
    }))
  }

  const handleWheel = (e: WheelEvent) => {
    if (e.deltaY === 0) return
    const down = e.deltaY > 0
    if (direction === 'up') scrollWindow(down ? -1 : 1)
    else scrollWindow(down ? 1 : -1)
    e.stopImmediatePropagation()
  }

  // Keys reach useSearchInput only through handleKeyDown below, so onExit is a
  // no-op — return/downArrow are handled there. onCancel still covers
  // escape/ctrl+c/ctrl+d. Backspace-on-empty is disabled so a held backspace
  // doesn't eject the user from the dialog.
  const {
    query,
    cursorOffset,
    handleKeyDown: handleSearchKeyDown,
    handlePaste,
  } = useSearchInput({
    isActive: true,
    onExit: () => {},
    onCancel,
    initialQuery,
    backspaceExitsOnEmpty: false,
  })

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'up' || (e.ctrl && e.key === 'p')) {
      e.preventDefault()
      e.stopImmediatePropagation()
      step(direction === 'up' ? 1 : -1)
      return
    }
    if (e.key === 'down' || (e.ctrl && e.key === 'n')) {
      e.preventDefault()
      e.stopImmediatePropagation()
      step(direction === 'up' ? -1 : 1)
      return
    }
    if (e.key === 'pageup' || e.key === 'pagedown') {
      e.preventDefault()
      e.stopImmediatePropagation()
      const pages = e.key === 'pagedown' ? 1 : -1
      step((direction === 'up' ? -pages : pages) * visibleCount)
      return
    }
    if (e.key === 'return') {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (multiSelect && marked.size > 0) {
        onSelectMany([...marked.values()])
        return
      }
      const selected = items[focusedIndex]
      if (selected) onSelect(selected)
      return
    }
    if (e.key === 'tab') {
      e.preventDefault()
      e.stopImmediatePropagation()
      const selected = items[focusedIndex]
      if (multiSelect) {
        toggleMark(selected)
        step(e.shift ? -1 : 1)
        return
      }
      const tabAction = e.shift ? (onShiftTab ?? onTab) : onTab
      if (tabAction) {
        tabAction.handler(selected!)
      } else if (selected) {
        onSelect(selected)
      }
      return
    }
    handleSearchKeyDown(e)
  }

  useEffect(() => {
    onQueryChange(query)
    setCursor({ focus: 0, window: 0 })
    setHovered(undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query])

  useEffect(() => {
    setCursor(previous => ({
      focus: clamp(previous.focus, 0, items.length - 1),
      window: clamp(previous.window, 0, maxWindow),
    }))
    setHovered(undefined)
  }, [items.length, maxWindow])

  useEffect(() => {
    if (resetKey === undefined) return
    setCursor({ focus: 0, window: 0 })
    setHovered(undefined)
  }, [resetKey])

  // A hovered item takes over the preview until the pointer leaves.
  const focused = items[focusedIndex]
  const previewItem = hovered ?? focused
  useEffect(() => {
    onFocus?.(previewItem)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewItem])

  const visible = items.slice(windowStart, windowStart + visibleCount)

  const handleItemClick = (item: T) => {
    if (multiSelect && marked.size > 0) toggleMark(item)
    else onSelect(item)
  }

  const emptyText =
    typeof emptyMessage === 'function' ? emptyMessage(query) : emptyMessage

  const statusLine = hasStatusLine ? (
    <Text dimColor>
      {matchLabel}
      {matchLabel && marked.size > 0 ? ' · ' : null}
      {marked.size > 0 ? (
        <Text>
          <Text color="success">{marked.size}</Text> selected
        </Text>
      ) : null}
      {!matchLabel && marked.size === 0 ? ' ' : null}
    </Text>
  ) : null

  const searchBox = (
    <SearchBox
      query={query}
      cursorOffset={cursorOffset}
      placeholder={placeholder}
      isFocused
      isTerminalFocused={isTerminalFocused}
    />
  )

  const listBlock = (
    <List
      visible={visible}
      windowStart={windowStart}
      visibleCount={visibleCount}
      total={items.length}
      focusedIndex={focusedIndex}
      direction={direction}
      getKey={getKey}
      renderItem={renderItem}
      emptyText={emptyText}
      marked={marked}
      onItemClick={handleItemClick}
      onItemHover={setHovered}
    />
  )

  const preview =
    renderPreview && previewItem ? (
      <Box flexDirection="column" flexGrow={1}>
        {renderPreview(previewItem)}
      </Box>
    ) : null

  // Structure must not depend on preview truthiness — when focused goes
  // undefined (e.g. delete clears matches), switching row→fragment would
  // change both layout AND gap count, bouncing the searchBox below.
  const listGroup =
    renderPreview && previewPosition === 'right' ? (
      <Box
        flexDirection="row"
        gap={2}
        height={visibleCount + (statusLine ? 1 : 0)}
      >
        <Box flexDirection="column" flexShrink={0}>
          {listBlock}
          {statusLine}
        </Box>
        {preview ?? <Box flexGrow={1} />}
      </Box>
    ) : (
      <Box flexDirection="column">
        {listBlock}
        {statusLine}
        {preview}
      </Box>
    )

  const inputAbove = direction !== 'up'
  return (
    <Pane color="permission">
      <Box
        flexDirection="column"
        tabIndex={0}
        autoFocus
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onWheel={handleWheel}
      >
        <Text bold color="permission">
          {title}
        </Text>
        {inputAbove && searchBox}
        {listGroup}
        {!inputAbove && searchBox}
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint
              chord={['up', 'down']}
              action={compact ? 'nav' : 'navigate'}
            />
            <KeyboardShortcutHint
              chord="enter"
              action={
                multiSelect && marked.size > 0
                  ? `accept ${marked.size}`
                  : compact
                    ? firstWord(selectAction)
                    : selectAction
              }
            />
            {multiSelect && (
              <KeyboardShortcutHint chord="tab" action="mark" />
            )}
            {!multiSelect && onTab && (
              <KeyboardShortcutHint chord="tab" action={onTab.action} />
            )}
            {!multiSelect && onShiftTab && !compact && (
              <KeyboardShortcutHint
                chord="shift+tab"
                action={onShiftTab.action}
                format={{ keyCase: 'lower' }}
              />
            )}
            <KeyboardShortcutHint chord="escape" action={cancelAction} />
            {extraHints}
          </Byline>
        </Text>
      </Box>
    </Pane>
  )
}

type ListProps<T> = Pick<
  Props<T>,
  'visibleCount' | 'direction' | 'getKey' | 'renderItem'
> & {
  visible: readonly T[]
  windowStart: number
  total: number
  focusedIndex: number
  emptyText: string
  marked: ReadonlyMap<string, T>
  onItemClick: (item: T) => void
  onItemHover: (item: T | undefined) => void
}

function List<T>({
  visible,
  windowStart,
  visibleCount,
  total,
  focusedIndex,
  direction,
  getKey,
  renderItem,
  emptyText,
  marked,
  onItemClick,
  onItemHover,
}: ListProps<T>): React.ReactNode {
  if (visible.length === 0) {
    return (
      <Box height={visibleCount} flexShrink={0}>
        <EmptyState>{emptyText}</EmptyState>
      </Box>
    )
  }

  const rows = visible.map((item, i) => {
    const key = getKey(item)
    const actualIndex = windowStart + i
    const isFocused = actualIndex === focusedIndex
    const isMarked = marked.has(key)
    const atLowEdge = i === 0 && windowStart > 0
    const atHighEdge =
      i === visible.length - 1 && windowStart + visibleCount! < total
    return (
      <ListItem
        key={key}
        isFocused={isFocused}
        isSelected={isMarked}
        showScrollUp={direction === 'up' ? atHighEdge : atLowEdge}
        showScrollDown={direction === 'up' ? atLowEdge : atHighEdge}
        styled={false}
        onClick={() => onItemClick(item)}
        onHoverChange={isHovered => isHovered && onItemHover(item)}
      >
        {renderItem(item, isFocused, isMarked)}
      </ListItem>
    )
  })

  return (
    <Box
      height={visibleCount}
      flexShrink={0}
      flexDirection={direction === 'up' ? 'column-reverse' : 'column'}
      onMouseLeave={() => onItemHover(undefined)}
    >
      {rows}
    </Box>
  )
}

function firstWord(s: string): string {
  const i = s.indexOf(' ')
  return i === -1 ? s : s.slice(0, i)
}
