import { isSynchronizedOutputSupported } from '../ink/terminal.js'
import {
  CURSOR_HOME,
  cursorPosition,
  ERASE_LINE,
  ERASE_SCREEN,
  ERASE_SCROLLBACK,
  RESET_SCROLL_REGION,
  setScrollRegion,
} from '../ink/termio/csi.js'
import { BSU, ESU, HIDE_CURSOR, SHOW_CURSOR } from '../ink/termio/dec.js'

/** What the scroll region should currently show, taken from the rendered ScrollBox. */
export type ViewportSnapshot = {
  lines: string[]
  scrollTop: number
  scrollHeight: number
  transcriptEnd: number
}

/** Split of the terminal between the scroll region and the rows painted below it. */
export type ViewportLayout = {
  contentHeight: number
  bottomTop: number
  bottomLines: string[]
  overlayLines: string[]
}

/**
 * Paints a main-screen (non alt-screen) layout with a DECSTBM scroll region:
 * the transcript scrolls inside the region so rows leaving its top land in the
 * terminal's own scrollback, and the rows below the region are drawn in place.
 */
export class DecstbmRenderer {
  private buf = ''
  private lastFrame = ''
  private syncOpen = false
  private suspended = false
  private restored = false
  private tailSlack = 0
  private contentOverlayRows = 0
  private overlayRatchet = 0
  private onScreen: string[] = []
  private replayPending = false
  private committedTop = 0
  private nativeHistory: string[] = []
  private pumpCursor = -1
  private _backfillNeeded = false
  private _gapRange: { from: number; to: number } | null = null
  private _suspendedCols = 0
  private _suspendedRows = 0
  contentHeight: number

  constructor(
    private readonly out: NodeJS.WriteStream,
    public cols: number,
    public rows: number,
  ) {
    this.contentHeight = Math.max(2, rows - MIN_BOTTOM_ROWS)
  }

  setup(): void {
    this.resetTransientState()
    this.buf += HIDE_CURSOR
    this.buf += '\n'.repeat(this.rows - this.contentHeight)
    this.buf += setScrollRegion(1, Math.max(2, this.contentHeight))
    for (let row = this.contentHeight; row < this.rows; row++) {
      this.clearLine(row)
    }
    this.commitImmediate()
  }

  suspend(): void {
    this.suspended = true
    this._suspendedCols = this.cols
    this._suspendedRows = this.rows
    this.buf += RESET_SCROLL_REGION
    this.commitImmediate()
  }

  resume(cols: number, rows: number): void {
    this.suspended = false
    const resized =
      cols !== this._suspendedCols || rows !== this._suspendedRows
    this.cols = cols
    this.rows = rows
    this.contentHeight = Math.max(2, rows - MIN_BOTTOM_ROWS)
    this.buf += HIDE_CURSOR
    this.buf += setScrollRegion(1, this.contentHeight)
    this.buf += CURSOR_HOME
    if (resized) {
      this.buf += ERASE_SCREEN + ERASE_SCROLLBACK + CURSOR_HOME
      this.resetTransientState()
      this.replayPending = true
      this.pumpCursor = this.nativeHistory.length > 0 ? 0 : -1
      this.lastFrame = ''
    }
    this.commitImmediate()
  }

  restore(): void {
    if (this.restored) return
    this.restored = true
    this.buf += RESET_SGR
    for (let row = this.contentHeight; row < this.rows; row++) {
      this.clearLine(row)
    }
    this.buf += RESET_SCROLL_REGION
    this.buf += cursorPosition(this.contentHeight + 1, 1)
    this.buf += SHOW_CURSOR
    this.commitImmediate()
  }

  /**
   * Bring the scroll region in line with the snapshot. Rows that scrolled past
   * the top are pushed out with newlines at the region's bottom; only rows that
   * differ from what is on screen are rewritten.
   */
  syncViewport(view: ViewportSnapshot, contentHeight: number): void {
    if (this.suspended) return
    if (this.pumpCursor >= 0) return
    if (!this.syncOpen && isSynchronizedOutputSupported()) {
      this.buf += BSU
      this.syncOpen = true
    }
    this.restoreUnderContentOverlay()
    if (this.replayPending) {
      this.replayPending = false
      this.committedTop = Math.min(view.scrollTop, view.transcriptEnd)
    }
    const top = Math.min(view.scrollTop, view.transcriptEnd)
    const advanced = Math.max(0, top - this.committedTop)
    if (advanced > 0) {
      const scrolled = Math.min(advanced, this.onScreen.length)
      if (scrolled > 0) {
        this.buf += cursorPosition(this.contentHeight, 1)
        this.buf += '\n'.repeat(scrolled)
        for (let i = 0; i < scrolled; i++) {
          this.nativeHistory.push(this.onScreen.shift()!)
        }
        if (this.nativeHistory.length > MAX_HISTORY_LINES) {
          this.nativeHistory.splice(
            0,
            this.nativeHistory.length - MAX_HISTORY_LINES,
          )
        }
      }
      const from = this.committedTop + scrolled
      this.committedTop = top
      // Rows that left the viewport without ever being on screen.
      if (from < top) this._gapRange = { from, to: top }
      if (this.nativeHistory.length === 0 && top > 0) {
        this._backfillNeeded = true
      }
    }
    if (contentHeight !== this.contentHeight) {
      this.contentHeight = contentHeight
      this.buf += setScrollRegion(1, Math.max(2, contentHeight))
    }
    const offset = Math.max(0, this.committedTop - view.scrollTop)
    const height = this.contentHeight
    const available = Math.min(view.lines.length, height)
    const visible = Math.max(0, available - offset)
    const missing = Math.max(0, height - this.onScreen.length)
    if (this.onScreen.length > height) this.onScreen.length = height
    while (this.onScreen.length < height) this.onScreen.push('')
    for (let row = 0; row < height; row++) {
      const line = row < visible ? view.lines[offset + row]! : ''
      if (row < height - missing && this.onScreen[row] === line) continue
      this.buf +=
        cursorPosition(row + 1, 1) + line + RESET_SGR + ERASE_TO_LINE_END
      this.onScreen[row] = line
    }
    this.tailSlack = Math.max(0, height - visible)
  }

  /**
   * Paint the rows below the scroll region (and any overlay) and flush. A frame
   * identical to the previous one is dropped.
   */
  draw(layout: ViewportLayout): void {
    if (this.suspended) return
    const wasSyncOpen = this.syncOpen
    if (!this.syncOpen && isSynchronizedOutputSupported()) this.buf += BSU
    const start = this.buf.length
    this.buf += HIDE_CURSOR
    this.restoreUnderContentOverlay()
    if (layout.contentHeight !== this.contentHeight) {
      this.contentHeight = layout.contentHeight
      this.buf += setScrollRegion(1, Math.max(2, layout.contentHeight))
    }
    for (let row = this.contentHeight; row < this.rows; row++) {
      this.clearLine(row)
    }
    if (this.tailSlack > 0) {
      const slackStart = this.contentHeight - this.tailSlack
      for (let row = slackStart; row < this.contentHeight; row++) {
        this.clearLine(row)
      }
    }
    this.writeOverlayLines(layout.bottomTop, layout.bottomLines)
    const overlayCount = layout.overlayLines.length
    if (overlayCount > 0) {
      // The overlay's top only moves up while it stays open.
      this.overlayRatchet = Math.max(this.overlayRatchet, overlayCount)
      const overlayTop = Math.max(0, this.rows - this.overlayRatchet)
      this.writeOverlayLines(overlayTop, layout.overlayLines)
      for (let row = overlayTop + overlayCount; row < this.rows; row++) {
        this.clearLine(row)
      }
      this.contentOverlayRows = Math.max(
        0,
        this.contentHeight - Math.max(0, overlayTop - 1),
      )
    } else {
      this.overlayRatchet = 0
      this.contentOverlayRows = 0
    }
    const frame = this.buf.slice(start)
    if (!wasSyncOpen && frame === this.lastFrame) {
      this.buf = ''
      this.syncOpen = false
      return
    }
    this.lastFrame = frame
    if (isSynchronizedOutputSupported()) this.buf += ESU
    this.syncOpen = false
    this.commitImmediate()
  }

  computeLayout(
    bottomLines: string[],
    overlayLines: string[],
  ): ViewportLayout {
    const bottomRows = Math.max(MIN_BOTTOM_ROWS, bottomLines.length)
    return {
      contentHeight: Math.max(2, this.rows - bottomRows),
      bottomTop: this.rows - bottomRows,
      bottomLines,
      overlayLines,
    }
  }

  /**
   * A width change or a shorter terminal clears the screen and scrollback and
   * replays the recorded history ('replay'); a taller one only moves the scroll
   * region ('adjust').
   */
  handleResize(cols: number, rows: number): 'noop' | 'replay' | 'adjust' {
    if (cols === this.cols && rows === this.rows) return 'noop'
    if (this.suspended) {
      this.cols = cols
      this.rows = rows
      return 'noop'
    }
    const widthChanged = cols !== this.cols
    const previousRows = this.rows
    this.cols = cols
    this.rows = rows
    const contentHeight = Math.max(2, rows - MIN_BOTTOM_ROWS)
    this.contentHeight = contentHeight
    if (widthChanged || rows < previousRows) {
      this.buf +=
        RESET_SCROLL_REGION + ERASE_SCREEN + ERASE_SCROLLBACK + CURSOR_HOME
      this.buf += setScrollRegion(1, Math.max(2, contentHeight))
      this.resetTransientState()
      this.replayPending = true
      this.pumpCursor = this.nativeHistory.length > 0 ? 0 : -1
      this.lastFrame = ''
      this.commitImmediate()
      return 'replay'
    }
    this.buf += setScrollRegion(1, Math.max(2, contentHeight))
    this.lastFrame = ''
    this.commitImmediate()
    return 'adjust'
  }

  /**
   * Feed the next batch of recorded history back into the terminal's scrollback.
   * Returns true while there is more to replay.
   */
  tickPump(): boolean {
    if (this.pumpCursor < 0) return false
    const history = this.nativeHistory
    this.buf += setScrollRegion(1, 2)
    const end = Math.min(this.pumpCursor + PUMP_BATCH_SIZE, history.length)
    for (; this.pumpCursor < end; this.pumpCursor++) {
      this.buf +=
        cursorPosition(1, 1) +
        history[this.pumpCursor] +
        RESET_SGR +
        ERASE_TO_LINE_END
      this.buf += cursorPosition(2, 1) + '\n'
    }
    this.buf += setScrollRegion(1, Math.max(2, this.contentHeight))
    this.lastFrame = ''
    this.commitImmediate()
    if (this.pumpCursor >= history.length) this.pumpCursor = -1
    return this.pumpCursor >= 0
  }

  consumeBackfillNeeded(): boolean {
    if (!this._backfillNeeded) return false
    this._backfillNeeded = false
    return true
  }

  consumeGapRange(): { from: number; to: number } | null {
    const range = this._gapRange
    this._gapRange = null
    return range
  }

  /** Append rows to the recorded history and schedule them for replay. */
  primeBackfill(lines: string[]): void {
    if (lines.length === 0) return
    const previousLength = this.nativeHistory.length
    for (const line of lines) {
      this.nativeHistory.push(line)
    }
    if (this.nativeHistory.length > MAX_HISTORY_LINES) {
      const overflow = this.nativeHistory.length - MAX_HISTORY_LINES
      this.nativeHistory.splice(0, overflow)
      this.pumpCursor = Math.max(0, previousLength - overflow)
    } else {
      this.pumpCursor = previousLength
    }
    this.replayPending = true
    if (previousLength > 0) this.onScreen.length = 0
  }

  switchTranscript(): void {
    this.buf += RESET_SCROLL_REGION + ERASE_SCREEN + ERASE_SCROLLBACK
    this.buf += CURSOR_HOME
    this.buf += setScrollRegion(1, Math.max(2, this.contentHeight))
    this.resetTransientState()
    this.nativeHistory.length = 0
    this.pumpCursor = -1
    this.replayPending = true
    this.lastFrame = ''
    this.commitImmediate()
  }

  private restoreUnderContentOverlay(): void {
    const overlayRows = this.contentOverlayRows
    if (overlayRows === 0) return
    this.contentOverlayRows = 0
    const height = this.contentHeight
    const shown = this.onScreen.length
    for (let i = 0; i < overlayRows; i++) {
      const row = height - 1 - i
      if (row < 0) break
      this.buf += cursorPosition(row + 1, 1) + ERASE_LINE
      const index = shown - 1 - i
      if (index >= 0) this.buf += this.onScreen[index] + RESET_SGR
    }
  }

  private resetTransientState(): void {
    this.tailSlack = 0
    this.contentOverlayRows = 0
    this.overlayRatchet = 0
    this.onScreen.length = 0
    this.committedTop = 0
  }

  private clearLine(row: number): void {
    this.buf += cursorPosition(row + 1, 1) + ERASE_LINE
  }

  private writeOverlayLines(top: number, lines: string[]): void {
    for (let i = 0; i < lines.length; i++) {
      this.buf +=
        cursorPosition(top + i + 1, 1) +
        lines[i] +
        RESET_SGR +
        ERASE_TO_LINE_END
    }
  }

  private commitImmediate(): void {
    if (this.buf.length === 0) return
    this.out.write(this.buf)
    this.buf = ''
  }

  // Test accessors

  _onScreen(): string[] {
    return this.onScreen
  }

  _committedTop(): number {
    return this.committedTop
  }

  _pumpCursor(): number {
    return this.pumpCursor
  }

  _nativeHistory(): string[] {
    return this.nativeHistory
  }

  _commitForTest(): void {
    this.commitImmediate()
  }

  _transient(): { tailSlack: number; overlayRows: number } {
    return {
      tailSlack: this.tailSlack,
      overlayRows: this.contentOverlayRows,
    }
  }
}

const RESET_SGR = '\x1B[0m'
const ERASE_TO_LINE_END = '\x1B[K'
const PUMP_BATCH_SIZE = 100
export const MAX_HISTORY_LINES = 10_000
export const MIN_BOTTOM_ROWS = 4
