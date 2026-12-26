// Ambiguous-width characters count as narrow (width 1), as the Unicode
// standard recommends for Western contexts.
const BUN_STRING_WIDTH_OPTS = { ambiguousIsNarrow: true } as const

/**
 * Get the display width of a string as it would appear in a terminal.
 *
 * Note: complex-script graphemes like Devanagari क्ष (ka+virama+ZWJ+ssa) render
 * as a single ligature glyph but occupy 2 terminal cells (wcwidth sums the base
 * consonants). Bun.stringWidth=2 matches terminal cell allocation, which is what
 * we need for cursor positioning.
 */
export function stringWidth(str: string): number {
  return Bun.stringWidth(str, BUN_STRING_WIDTH_OPTS)
}
