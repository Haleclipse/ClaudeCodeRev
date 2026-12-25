// Follows the DEC private modes a PTY's output turns on (mouse tracking, focus
// and theme events, bracketed paste), so an attaching client can turn them on
// again.

/** The modes that are followed. */
const TRACKED_MODES = new Set([1000, 1002, 1003, 1004, 1006, 2004, 2031])
/** `CSI ? Pm h` sets the modes in Pm, `CSI ? Pm l` resets them. */
const DEC_MODE_SEQUENCE = /\x1b\[\?([\d;]+)([hl])/g

export function createDecModeTracker() {
  const modes = new Set<number>()
  let pending = ''
  return {
    /**
     * Read a chunk of output, calling `onEnable` for each mode it turns on.
     * Returns whether the set of modes changed.
     */
    feed(chunk: string, onEnable?: (mode: number) => void): boolean {
      const data = pending ? pending + chunk : chunk
      DEC_MODE_SEQUENCE.lastIndex = 0
      let match: RegExpExecArray | null
      let consumed = 0,
        changed = false
      while ((match = DEC_MODE_SEQUENCE.exec(data)) !== null) {
        const set = match[2] === 'h'
        for (const param of match[1]!.split(';')) {
          const mode = Number(param)
          if (TRACKED_MODES.has(mode) && modes.has(mode) !== set) {
            if (set) {
              modes.add(mode)
              onEnable?.(mode)
            } else {
              modes.delete(mode)
            }
            changed = true
          }
        }
        consumed = match.index + match[0].length
      }
      // A sequence cut off at the end of the chunk, within its last 16
      // characters, is completed by the next one
      const tail = data.slice(Math.max(consumed, data.length - 16)),
        escapeAt = tail.lastIndexOf('\x1b')
      pending =
        escapeAt >= 0 && /^\x1b(\[(\?[\d;]*)?)?$/.test(tail.slice(escapeAt))
          ? tail.slice(escapeAt)
          : ''
      return changed
    },
    /** Take modes recorded earlier as on. */
    seed(recorded: number[]): void {
      for (const mode of recorded) {
        if (TRACKED_MODES.has(mode)) modes.add(mode)
      }
    },
    /** The followed modes that are on. */
    snapshot(): number[] {
      return [...modes]
    },
  }
}

export type DecModeTracker = ReturnType<typeof createDecModeTracker>
