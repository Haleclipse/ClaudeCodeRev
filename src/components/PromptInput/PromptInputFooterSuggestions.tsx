import * as React from 'react'
import { memo, type ReactNode } from 'react'
import figures from 'figures'
import { DIAMOND_OPEN } from '../../constants/figures.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { Box, Text } from '../../ink.js'
import {
  truncatePathMiddle,
  truncateStartToWidth,
  truncateToWidth,
  truncateToWidthNoEllipsis,
} from '../../utils/format.js'
import type { Theme } from '../../utils/theme.js'
import { EmptyState } from '../design-system/EmptyState.js'

export type SuggestionItem = {
  id: string
  displayText: string
  tag?: string
  description?: string
  metadata?: unknown
  color?: keyof Theme
  /** The alias the typed text matched, for command suggestions. */
  matchedAlias?: string
  /** The typed text, whose characters are highlighted in the row. */
  query?: string
}

export type SuggestionType =
  | 'command'
  | 'file'
  | 'directory'
  | 'agent'
  | 'shell'
  | 'custom-title'
  | 'slack-channel'
  | 'emoji'
  | 'none'

// Runs of whitespace in a description collapse to one space
const WHITESPACE_RUNS = /\s+/g

export const OVERLAY_MAX_ITEMS = 5

/**
 * Get the icon for a suggestion based on its type
 * Icons: + for files, ◇ for MCP resources and resource templates, * for agents
 */
function getIcon(itemId: string): string {
  if (itemId.startsWith('file-')) return '+'
  if (itemId.startsWith('mcp-resource-')) return DIAMOND_OPEN
  if (itemId.startsWith('mcp-template')) return DIAMOND_OPEN
  if (itemId.startsWith('agent-')) return '*'
  return '+'
}

/**
 * The [start, end) ranges of `text` that match `query` (lowercase): the first
 * substring match, else the characters of `query` found in order. Empty when
 * a character is missing. With `contiguousOnly` only a substring match counts.
 */
function findMatchRanges(
  text: string,
  query: string,
  contiguousOnly = false,
): [number, number][] {
  const lowerText = text.toLowerCase()
  if (lowerText.length !== text.length) return []

  const index = lowerText.indexOf(query)
  if (index !== -1) return [[index, index + query.length]]
  if (contiguousOnly) return []

  const ranges: [number, number][] = []
  let from = 0
  for (const char of query) {
    const at = lowerText.indexOf(char, from)
    if (at === -1) return []
    const end = at + char.length
    const last = ranges.at(-1)
    if (last && last[1] === at) last[1] = end
    else ranges.push([at, end])
    from = end
  }
  return ranges
}

/** `text` with the characters matching `query` in the suggestion color. */
function HighlightedText({
  text,
  query,
  color,
  dimColor,
  bold,
  contiguousOnly,
}: {
  text: string
  query: string | undefined
  color: keyof Theme | undefined
  dimColor: boolean
  bold?: boolean
  contiguousOnly?: boolean
}): ReactNode {
  const ranges = query ? findMatchRanges(text, query, contiguousOnly) : []
  if (ranges.length === 0) {
    return (
      <Text color={color} dimColor={dimColor} bold={bold}>
        {text}
      </Text>
    )
  }

  const parts: ReactNode[] = []
  const addPart = (start: number, end: number, isMatch: boolean) => {
    if (start >= end) return
    parts.push(
      <Text
        key={start}
        color={isMatch ? 'suggestion' : color}
        dimColor={!isMatch && dimColor}
        bold={bold}
      >
        {text.slice(start, end)}
      </Text>,
    )
  }
  let position = 0
  for (const [start, end] of ranges) {
    addPart(position, start, false)
    addPart(start, end, true)
    position = end
  }
  addPart(position, text.length, false)
  return <>{parts}</>
}

/**
 * Check if an item is a unified suggestion type (file, mcp-resource,
 * mcp-template, or agent)
 */
function isUnifiedSuggestion(itemId: string): boolean {
  return (
    itemId.startsWith('file-') ||
    itemId.startsWith('mcp-resource-') ||
    itemId.startsWith('mcp-template') ||
    itemId.startsWith('agent-')
  )
}

const SuggestionItemRow = memo(function SuggestionItemRow({
  item,
  maxColumnWidth,
  isSelected,
  allowWrap = true,
}: {
  item: SuggestionItem
  maxColumnWidth?: number
  isSelected: boolean
  /** Whether a long command description may continue on a second row. */
  allowWrap?: boolean
}): ReactNode {
  const columns = useTerminalSize().columns
  const isUnified = isUnifiedSuggestion(item.id)

  // For unified suggestions (file, mcp-resource, mcp-template, agent), use single-line layout with icon
  if (isUnified) {
    const icon = getIcon(item.id)
    const textColor: keyof Theme | undefined = isSelected
      ? 'suggestion'
      : undefined
    const dimColor = !isSelected

    const isFile = item.id.startsWith('file-')
    const isMcpResource = item.id.startsWith('mcp-resource-')
    const isMcpTemplateValue = item.id.startsWith('mcp-template-value::')
    const isMcpTemplate = item.id.startsWith('mcp-template::')

    // Calculate layout widths
    // Layout: "X " (2) + displayText + " – " (3) + description + padding (4)
    const iconWidth = 2 // icon + space (fixed)
    const paddingWidth = 4
    const separatorWidth = item.description ? 3 : 0 // ' – ' separator

    // For files and MCP resource templates, truncate middle of path to show
    // both directory context and filename; template values keep their tail
    // (truncated from the start)
    // For MCP resources, limit displayText to 30 chars (truncate from end)
    // For agents, no truncation
    let displayText: string
    if (isFile || isMcpTemplate || isMcpTemplateValue) {
      // Reserve space for description if present, otherwise use all available space
      const descReserve = item.description
        ? Math.min(20, stringWidth(item.description))
        : 0
      const maxPathLength =
        columns - iconWidth - paddingWidth - separatorWidth - descReserve
      displayText = isMcpTemplateValue
        ? truncateStartToWidth(item.displayText, maxPathLength)
        : truncatePathMiddle(item.displayText, maxPathLength)
    } else if (isMcpResource) {
      const maxDisplayTextLength = 30
      displayText = truncateToWidth(item.displayText, maxDisplayTextLength)
    } else {
      displayText = item.displayText
    }

    const availableWidth =
      columns -
      iconWidth -
      stringWidth(displayText) -
      separatorWidth -
      paddingWidth

    // Build the full line as a single string to prevent wrapping
    let lineContent: string
    if (item.description) {
      const maxDescLength = Math.max(0, availableWidth)
      const truncatedDesc = truncateToWidth(
        item.description.replace(WHITESPACE_RUNS, ' '),
        maxDescLength,
      )
      lineContent = `${icon} ${displayText} – ${truncatedDesc}`
    } else {
      lineContent = `${icon} ${displayText}`
    }

    return (
      <Text color={textColor} dimColor={dimColor} wrap="truncate">
        {lineContent}
      </Text>
    )
  }

  // For non-unified suggestions (commands, shell, etc.), use improved layout from main
  // Cap the command name column at 40% of terminal width to ensure description has space
  const maxNameWidth = Math.floor(columns * 0.4)
  const displayTextWidth = Math.min(
    maxColumnWidth ?? stringWidth(item.displayText) + 5,
    maxNameWidth,
  )

  const textColor = item.color || (isSelected ? 'suggestion' : undefined)
  const shouldDim = !isSelected
  // Emoji items are marked with a pointer and drawn bold when selected
  const isEmoji = item.id.startsWith('emoji:')
  const prefix = isEmoji ? (isSelected ? `${figures.pointer} ` : '  ') : ''
  const prefixWidth = stringWidth(prefix)
  const boldRow = isEmoji && isSelected

  // Truncate and pad the display text to fixed width
  let displayText = item.displayText
  if (stringWidth(displayText) > displayTextWidth - 2) {
    displayText = truncateToWidth(displayText, displayTextWidth - 2)
  }
  const namePadding = ' '.repeat(
    Math.max(0, displayTextWidth - stringWidth(displayText) - prefixWidth),
  )

  const tagText = item.tag ? `[${item.tag}] ` : ''
  const tagWidth = stringWidth(tagText)
  const descriptionWidth = Math.max(
    0,
    columns - displayTextWidth - tagWidth - 4,
  )
  // Skill descriptions can contain newlines (e.g. /claude-api's "TRIGGER
  // when:" block). A multi-line row grows the overlay past minHeight; when
  // the filter narrows past that skill, the overlay shrinks and leaves
  // ghost rows. Flatten to one line before splitting or truncating.
  const description = item.description
    ? item.description.replace(WHITESPACE_RUNS, ' ').trim()
    : ''
  const [firstLine, secondLine] = allowWrap
    ? splitDescription(description, descriptionWidth)
    : [truncateToWidth(description, descriptionWidth), '']
  const descriptionColor = isSelected ? 'suggestion' : undefined

  const firstRow = (
    <Text wrap="truncate">
      {prefix ? (
        <Text color={textColor} dimColor={shouldDim} bold={boldRow}>
          {prefix}
        </Text>
      ) : null}
      <HighlightedText
        text={displayText}
        query={item.query}
        color={textColor}
        dimColor={shouldDim}
        bold={boldRow}
      />
      <Text color={textColor} dimColor={shouldDim} bold={boldRow}>
        {namePadding}
      </Text>
      {tagText ? <Text dimColor>{tagText}</Text> : null}
      <HighlightedText
        text={firstLine}
        query={item.query}
        color={descriptionColor}
        dimColor={!isSelected}
        bold={boldRow}
        contiguousOnly
      />
    </Text>
  )
  if (!secondLine) return firstRow

  // The second row is indented to where the description starts
  const indent = displayTextWidth + tagWidth
  const descriptionRest = truncateToWidth(
    secondLine,
    Math.max(0, columns - indent - 4),
  )
  return (
    <Box flexDirection="column">
      {firstRow}
      <Text wrap="truncate">
        {' '.repeat(indent)}
        <HighlightedText
          text={descriptionRest}
          query={item.query}
          color={descriptionColor}
          dimColor={!isSelected}
          bold={boldRow}
          contiguousOnly
        />
      </Text>
    </Box>
  )
})

type Props = {
  suggestions: SuggestionItem[]
  selectedSuggestion: number
  maxColumnWidth?: number
  /** Shown in place of the list when there are no suggestions. */
  emptyMessage?: string
  /**
   * When true, the suggestions are rendered inside a position=absolute
   * overlay. We omit minHeight and flex-end so the y-clamp in the
   * renderer doesn't push fewer items down into the prompt area.
   */
  overlay?: boolean
  /** When true, no blank padding rows are added after the suggestions. */
  noPad?: boolean
  /** Accepts the suggestion at this index; given, the rows take the mouse. */
  onSelect?: (index: number) => void
  /** The suggestion under the pointer, highlighted over the selected one. */
  hoveredId?: string | null
  onHoverChange?: (id: string | null) => void
}

export function PromptInputFooterSuggestions({
  suggestions,
  selectedSuggestion,
  maxColumnWidth: maxColumnWidthProp,
  emptyMessage,
  overlay,
  noPad,
  onSelect,
  hoveredId,
  onHoverChange,
}: Props): ReactNode {
  const { rows, columns } = useTerminalSize()
  // Maximum number of rows to show at once (leaving space for prompt).
  // Overlay mode (fullscreen) uses a fixed 5 — the floating box sits over
  // the ScrollBox, so terminal height isn't the constraint.
  // Inline, it is half the terminal height (at least 6, leaving 3 rows)
  const rowBudget = overlay
    ? OVERLAY_MAX_ITEMS
    : Math.max(1, Math.min(Math.max(6, Math.floor(rows / 2)), rows - 3))

  // No suggestions to display
  if (suggestions.length === 0) {
    if (!emptyMessage) return null
    const emptyPaddingRows = noPad ? 0 : Math.max(0, rowBudget - 1)
    return (
      <Box
        flexDirection="column"
        justifyContent={overlay ? undefined : 'flex-end'}
      >
        <EmptyState>{emptyMessage}</EmptyState>
        {Array.from({ length: emptyPaddingRows }, (_, i) => (
          <Text key={`pad-${i}`}> </Text>
        ))}
      </Box>
    )
  }

  // Use prop if provided (stable width from all commands), otherwise calculate from visible
  const maxColumnWidth =
    maxColumnWidthProp ??
    Math.max(...suggestions.map(item => stringWidth(item.displayText))) + 5

  // Window the list by rows: a command suggestion with a long description
  // takes two
  const allowWrap = rowBudget >= 2
  const rowCounts = suggestions.map(item =>
    allowWrap ? getSuggestionRowCount(item, columns, maxColumnWidth) : 1,
  )
  const selectedIndex = Math.max(
    0,
    Math.min(selectedSuggestion, suggestions.length - 1),
  )
  let startIndex = selectedIndex
  let endIndex = selectedIndex + 1
  let usedRows = rowCounts[selectedIndex] ?? 1
  let rowsAbove = 0
  const halfRows = Math.floor(rowBudget / 2)
  // Fill up to half the window above the selection, then below it, then
  // whatever is left above
  while (
    startIndex > 0 &&
    usedRows < rowBudget &&
    rowsAbove + (rowCounts[startIndex - 1] ?? 1) <= halfRows
  ) {
    startIndex--
    rowsAbove += rowCounts[startIndex] ?? 1
  }
  usedRows += rowsAbove
  while (
    endIndex < suggestions.length &&
    usedRows + (rowCounts[endIndex] ?? 1) <= rowBudget
  ) {
    usedRows += rowCounts[endIndex] ?? 1
    endIndex++
  }
  while (
    startIndex > 0 &&
    usedRows + (rowCounts[startIndex - 1] ?? 1) <= rowBudget
  ) {
    startIndex--
    usedRows += rowCounts[startIndex] ?? 1
  }

  const visibleItems = suggestions.slice(startIndex, endIndex)
  // Pad with blank rows so the suggestion area always spans rowBudget
  // rows, whatever the number of matches (unless noPad)
  const paddingRows = noPad ? 0 : Math.max(0, rowBudget - usedRows)
  const selectedId = suggestions[selectedSuggestion]?.id
  // A hovered suggestion of this list takes the highlight
  const hoveredItemId =
    hoveredId != null && suggestions.some(item => item.id === hoveredId)
      ? hoveredId
      : undefined

  // In non-overlay (inline) mode, justifyContent keeps suggestions
  // anchored to the bottom (near the prompt). In overlay mode we omit
  // both minHeight and flex-end: the parent is position=absolute with
  // bottom='100%', so its y is clamped to 0 by the renderer when it
  // would go negative. Adding minHeight + flex-end would create empty
  // padding rows that shift the visible items down into the prompt area
  // when the list takes fewer rows than rowBudget.
  return (
    <Box
      flexDirection="column"
      justifyContent={overlay ? undefined : 'flex-end'}
      onMouseLeave={onSelect ? () => onHoverChange?.(null) : undefined}
    >
      {visibleItems.map((item, offset) => {
        const index = startIndex + offset
        const row = (
          <SuggestionItemRow
            key={item.id}
            item={item}
            maxColumnWidth={maxColumnWidth}
            isSelected={item.id === (hoveredItemId ?? selectedId)}
            allowWrap={allowWrap}
          />
        )
        if (!onSelect) return row
        return (
          <Box
            key={item.id}
            onMouseEnter={() => onHoverChange?.(item.id)}
            onClick={() => onSelect(index)}
          >
            {row}
          </Box>
        )
      })}
      {Array.from({ length: paddingRows }, (_, i) => (
        <Text key={`pad-${i}`}> </Text>
      ))}
    </Box>
  )
}

/** Rows the item takes when command descriptions may wrap. */
function getSuggestionRowCount(
  item: SuggestionItem,
  columns: number,
  maxColumnWidth: number,
): number {
  if (isUnifiedSuggestion(item.id) || !item.description) return 1
  const nameWidth = Math.min(maxColumnWidth, Math.floor(columns * 0.4))
  const tagWidth = item.tag ? stringWidth(`[${item.tag}] `) : 0
  const descriptionWidth = Math.max(0, columns - nameWidth - tagWidth - 4)
  if (descriptionWidth <= 0) return 1
  const description = item.description.replace(WHITESPACE_RUNS, ' ').trim()
  return stringWidth(description) > descriptionWidth ? 2 : 1
}

/**
 * Splits `text` into what fits in `width` and the rest, breaking at a space
 * when there is one.
 */
function splitDescription(text: string, width: number): [string, string] {
  if (width <= 0 || stringWidth(text) <= width) return [text, '']
  const head = truncateToWidthNoEllipsis(text, width)
  const rest = text.slice(head.length)
  if (rest.startsWith(' ')) return [head, rest.trimStart()]
  const lastSpace = head.lastIndexOf(' ')
  if (lastSpace > 0) {
    return [head.slice(0, lastSpace), text.slice(lastSpace + 1)]
  }
  return [head, rest]
}

export default memo(PromptInputFooterSuggestions)
