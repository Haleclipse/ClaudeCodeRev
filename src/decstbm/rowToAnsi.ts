import {
  cellAtIndex,
  CellWidth,
  type Screen,
  type StylePool,
} from '../ink/screen.js'
import { link, LINK_END } from '../ink/termio/osc.js'

/**
 * Serialize one screen row to an ANSI string. Trailing unstyled blanks are
 * dropped, and a row with nothing to show yields ''.
 */
export function rowToAnsi(
  screen: Screen,
  stylePool: StylePool,
  row: number,
): string {
  const width = screen.width
  const rowStart = row * width
  let last = -1
  for (let col = width - 1; col >= 0; col--) {
    const cell = cellAtIndex(screen, rowStart + col)
    if (cell.width === CellWidth.SpacerTail) continue
    // Bit 0 of a styleId marks styles that are visible on a space.
    if (
      cell.char === ' ' &&
      (cell.styleId & 1) === 0 &&
      cell.hyperlink === undefined
    ) {
      continue
    }
    last = col
    break
  }
  if (last < 0) return ''
  let result = ''
  let styleId = stylePool.none
  let hyperlink: string | undefined
  for (let col = 0; col <= last; col++) {
    const cell = cellAtIndex(screen, rowStart + col)
    if (
      cell.width === CellWidth.SpacerTail ||
      cell.width === CellWidth.SpacerHead
    ) {
      continue
    }
    if (cell.hyperlink !== hyperlink) {
      if (hyperlink !== undefined) result += LINK_END
      if (cell.hyperlink !== undefined) result += link(cell.hyperlink)
      hyperlink = cell.hyperlink
    }
    result += stylePool.transition(styleId, cell.styleId)
    styleId = cell.styleId
    result += cell.char
  }
  if (hyperlink !== undefined) result += LINK_END
  if (styleId !== stylePool.none) result += RESET_SGR
  return result
}

const RESET_SGR = '\x1B[0m'
