import React, { Children, Fragment, isValidElement } from 'react'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { clamp } from '../../ink/layout/geometry.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { Box, Text } from '../../ink.js'
import { getTextContent } from '../../utils/getTextContent.js'

type BoxStyle = 'plain' | 'grid' | 'simple' | 'minimal'

type ColumnWidth =
  | number
  | { min?: number; max?: number }
  | { ratio: number; min?: number; max?: number }

export type Column = {
  header?: React.ReactNode
  align?: 'start' | 'center' | 'end'
  bold?: boolean
  dim?: boolean
  width?: ColumnWidth
}

type TableProps = {
  box?: BoxStyle
  columns: Column[]
  children?: React.ReactNode
  forceWidth?: number
}

const ALIGN_TO_JUSTIFY = {
  start: 'flex-start',
  center: 'center',
  end: 'flex-end',
} as const

const COLUMN_GAP = 2

// Width taken by borders / separators for n columns
function getBorderWidth(box: BoxStyle, columnCount: number): number {
  switch (box) {
    case 'grid':
      return 3 * columnCount + 1
    case 'simple':
      return 3 * columnCount - 1
    case 'minimal':
    case 'plain':
      return COLUMN_GAP * (columnCount - 1)
  }
}

function isTextCell(node: React.ReactNode): boolean {
  if (typeof node === 'string' || typeof node === 'number') return true
  if (isValidElement(node) && node.type === Fragment) return true
  return false
}

function renderCell(
  cell: React.ReactNode,
  column: Column,
  isHeader: boolean,
): React.ReactNode {
  if (!isTextCell(cell)) return cell
  return (
    <Text dimColor={column.dim && !isHeader} bold={column.bold || isHeader}>
      {cell}
    </Text>
  )
}

function getCellWidth(cell: React.ReactNode): number {
  return stringWidth(getTextContent(cell))
}

function computeColumnWidths(
  columns: Column[],
  rows: React.ReactNode[][],
  hasHeader: boolean,
  totalWidth: number,
  box: BoxStyle,
): number[] {
  const columnCount = columns.length
  const contentWidths = columns.map((column, i) => {
    let width = hasHeader ? getCellWidth(column.header) : 0
    for (const row of rows) {
      width = Math.max(width, getCellWidth(row[i]))
    }
    return width
  })
  const widths: number[] = Array(columnCount)
  const ratioColumns: number[] = []
  for (let i = 0; i < columnCount; i++) {
    const columnWidth = columns[i]!.width
    if (typeof columnWidth === 'number') {
      widths[i] = columnWidth
    } else if (
      columnWidth &&
      'ratio' in columnWidth &&
      columnWidth.ratio !== undefined
    ) {
      ratioColumns.push(i)
      widths[i] = 0
    } else if (columnWidth) {
      widths[i] = clamp(
        contentWidths[i]!,
        columnWidth.min ?? 0,
        columnWidth.max ?? Infinity,
      )
    } else {
      widths[i] = contentWidths[i]!
    }
  }
  if (ratioColumns.length > 0) {
    const fixedWidth = widths.reduce((sum, w) => sum + w, 0)
    const remaining = Math.max(
      0,
      totalWidth - getBorderWidth(box, columnCount) - fixedWidth,
    )
    const ratioTotal = ratioColumns.reduce(
      (sum, i) => sum + ((columns[i]!.width as { ratio?: number }).ratio ?? 0),
      0,
    )
    for (const i of ratioColumns) {
      const columnWidth = columns[i]!.width as {
        ratio?: number
        min?: number
        max?: number
      }
      const share =
        ratioTotal > 0
          ? Math.floor((remaining * (columnWidth.ratio ?? 0)) / ratioTotal)
          : 0
      widths[i] = clamp(share, columnWidth.min ?? 1, columnWidth.max ?? Infinity)
    }
  }
  return widths
}

function ColumnSeparator({ box }: { box: BoxStyle }): React.ReactNode {
  if (box === 'grid' || box === 'simple') {
    return <Text dimColor> │ </Text>
  }
  return <Box width={COLUMN_GAP} flexShrink={0} />
}

function Edge({
  box,
  side,
}: {
  box: BoxStyle
  side: 'left' | 'right'
}): React.ReactNode {
  if (box === 'grid') {
    const edge = side === 'left' ? '│ ' : ' │'
    return <Text dimColor>{edge}</Text>
  }
  if (box === 'simple') {
    return <Text> </Text>
  }
  return null
}

function BorderRow({
  box,
  type,
  widths,
}: {
  box: BoxStyle
  type: 'top' | 'bottom' | 'header'
  widths: number[]
}): React.ReactNode {
  if (box === 'minimal') {
    return (
      <Box flexDirection="row">
        {widths.map((width, i) => (
          <React.Fragment key={i}>
            {i > 0 && <Box width={COLUMN_GAP} flexShrink={0} />}
            <Text dimColor>{'─'.repeat(width)}</Text>
          </React.Fragment>
        ))}
      </Box>
    )
  }
  const segments = widths.map(width => '─'.repeat(width + 2))
  if (box === 'simple') {
    return <Text dimColor>{segments.join('┼')}</Text>
  }
  const [left, join, right] =
    type === 'top'
      ? ['┌', '┬', '┐']
      : type === 'bottom'
        ? ['└', '┴', '┘']
        : ['├', '┼', '┤']
  return (
    <Text dimColor>
      {left}
      {segments.join(join)}
      {right}
    </Text>
  )
}

function TableRow({
  cells,
  columns,
  widths,
  box,
  isHeader,
}: {
  cells: React.ReactNode[]
  columns: Column[]
  widths: number[]
  box: BoxStyle
  isHeader: boolean
}): React.ReactNode {
  return (
    <Box flexDirection="row">
      <Edge box={box} side="left" />
      {columns.map((column, i) => (
        <React.Fragment key={i}>
          {i > 0 && <ColumnSeparator box={box} />}
          <Box
            width={widths[i] || undefined}
            flexShrink={0}
            justifyContent={ALIGN_TO_JUSTIFY[column.align ?? 'start']}
          >
            {renderCell(cells[i], column, isHeader)}
          </Box>
        </React.Fragment>
      ))}
      <Edge box={box} side="right" />
    </Box>
  )
}

// Table.Row only renders its children; Table reads them as the row's cells
function Row({ children }: { children?: React.ReactNode }): React.ReactNode {
  return <>{children}</>
}

function TableImpl({
  box = 'plain',
  columns,
  children,
  forceWidth,
}: TableProps): React.ReactNode {
  const { columns: terminalColumns } = useTerminalSize()
  const totalWidth = forceWidth ?? terminalColumns
  const rowElements = Children.toArray(children).filter(isValidElement)
  const rows = rowElements.map(row =>
    Children.toArray((row.props as { children?: React.ReactNode }).children),
  )
  const hasHeader = columns.some(column => column.header !== undefined)
  const widths = computeColumnWidths(columns, rows, hasHeader, totalWidth, box)
  return (
    <Box flexDirection="column">
      {box === 'grid' && <BorderRow box={box} type="top" widths={widths} />}
      {hasHeader && (
        <TableRow
          cells={columns.map(column => column.header)}
          columns={columns}
          widths={widths}
          box={box}
          isHeader
        />
      )}
      {hasHeader && box !== 'plain' && (
        <BorderRow box={box} type="header" widths={widths} />
      )}
      {rows.map((cells, i) => (
        <TableRow
          key={rowElements[i]!.key ?? i}
          cells={cells}
          columns={columns}
          widths={widths}
          box={box}
          isHeader={false}
        />
      ))}
      {box === 'grid' && <BorderRow box={box} type="bottom" widths={widths} />}
    </Box>
  )
}

export const Table = Object.assign(TableImpl, { Row })
