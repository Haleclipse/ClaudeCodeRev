import { lineWidth } from './line-width-cache.js'

// Rows `text` takes when each of its lines wraps at `width` columns (an empty
// line takes one); without a positive, finite width each line is one row
export function countWrappedRows(text: string, width: number): number {
  const unbounded = width <= 0 || !Number.isFinite(width)
  let rows = 0
  let start = 0
  while (start <= text.length) {
    const end = text.indexOf('\n', start)
    const line = end === -1 ? text.substring(start) : text.substring(start, end)
    if (unbounded) {
      rows++
    } else {
      const columns = lineWidth(line)
      rows += columns === 0 ? 1 : Math.ceil(columns / width)
    }
    if (end === -1) break
    start = end + 1
  }
  return rows
}
