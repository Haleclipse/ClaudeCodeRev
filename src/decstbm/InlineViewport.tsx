import React, { useInsertionEffect, useLayoutEffect, useRef } from 'react'
import { useTerminalSize } from '../hooks/useTerminalSize.js'
import Box from '../ink/components/Box.js'
import ScrollBox, {
  type ScrollBoxHandle,
} from '../ink/components/ScrollBox.js'
import type { DOMElement } from '../ink/dom.js'
import type { Frame } from '../ink/frame.js'
import instances from '../ink/instances.js'
import { nodeCache } from '../ink/node-cache.js'
import Output from '../ink/output.js'
import renderNodeToOutput, {
  dropSubtreeCache,
  resetLayoutShifted,
} from '../ink/render-node-to-output.js'
import { createScreen, type StylePool } from '../ink/screen.js'
import {
  DecstbmRenderer,
  MAX_HISTORY_LINES,
  MIN_BOTTOM_ROWS,
} from './renderer.js'
import { rowToAnsi } from './rowToAnsi.js'
import { TranscriptEndContext } from './transcriptEnd.js'

type Props = {
  scrollable: React.ReactNode
  bottom: React.ReactNode
  /** Rendered above `bottom`, inside the same pinned box. */
  pushUp?: React.ReactNode
  /** Drawn over the bottom of the terminal. */
  overlay?: React.ReactNode
  scrollRef?: React.RefObject<ScrollBoxHandle | null>
}

/**
 * Main-screen layout with a pinned bottom area. The Ink tree renders as usual,
 * but its frames are consumed by a DecstbmRenderer (through `frameSink`)
 * instead of the regular log output.
 */
export function InlineViewport({
  scrollable,
  bottom,
  pushUp,
  overlay,
  scrollRef,
}: Props): React.ReactNode {
  'use no memo'

  const terminalSize = useTerminalSize()
  const columns = terminalSize.columns
  const rows = terminalSize.rows
  const rendererRef = useRef<DecstbmRenderer | null>(null)
  const bottomRef = useRef<DOMElement>(null)
  const overlayRef = useRef<DOMElement>(null)
  const transcriptEndRef = useRef<DOMElement>(null)
  const localScrollRef = useRef<ScrollBoxHandle | null>(null)
  const boxRef = scrollRef ?? localScrollRef

  useInsertionEffect(() => {
    const ink = instances.get(process.stdout)
    if (!ink) return
    const renderer = new DecstbmRenderer(process.stdout, columns, rows)
    renderer.setup()
    rendererRef.current = renderer
    let suspendedForAltScreen = false
    ink.frameSink = (frame, stylePool) => {
      const current = rendererRef.current
      if (!current) return false
      if (ink.isAltScreenActive) {
        if (!suspendedForAltScreen) {
          current.suspend()
          suspendedForAltScreen = true
        }
        return false
      }
      if (suspendedForAltScreen) {
        suspendedForAltScreen = false
        current.resume(current.cols, current.rows)
      }
      const pumping = current.tickPump()
      const bottomLines = readNodeLines(frame, stylePool, bottomRef.current)
      const overlayLines = readNodeLines(frame, stylePool, overlayRef.current)
      const layout = current.computeLayout(bottomLines, overlayLines)
      const box = boxRef.current?.getDomElement() ?? null
      if (box) {
        const rect = nodeCache.get(box)
        const lines: string[] = []
        if (rect && rect.height > 0) {
          const end = Math.min(rect.y + rect.height, frame.screen.height)
          for (let row = rect.y; row < end; row++) {
            lines.push(rowToAnsi(frame.screen, stylePool, row))
          }
        }
        const scrollHeight = box.scrollHeight ?? 0
        const transcriptEnd =
          transcriptOffset(transcriptEndRef.current, box) ?? scrollHeight
        current.syncViewport(
          {
            lines,
            scrollTop: box.scrollTop ?? 0,
            scrollHeight,
            transcriptEnd,
          },
          layout.contentHeight,
        )
      }
      let backfilled = false
      if (box) {
        const gap = current.consumeGapRange()
        const needed = current.consumeBackfillNeeded()
        if (gap || needed) {
          const from = gap ? gap.from : 0
          const to = gap ? gap.to : (box.scrollTop ?? 0)
          const lines = renderContentRows(
            box,
            from,
            to,
            current.cols,
            ink.getStylePool(),
          )
          if (lines.length > 0) {
            current.primeBackfill(lines)
            backfilled = true
          }
        }
      }
      current.draw(layout)
      return pumping || backfilled ? 'tick' : true
    }
    return () => {
      ink.frameSink = null
      renderer.restore()
      rendererRef.current = null
    }
  }, [])

  const sizeRef = useRef({ cols: columns, rows })
  useLayoutEffect(() => {
    if (columns === sizeRef.current.cols && rows === sizeRef.current.rows) {
      return
    }
    sizeRef.current = { cols: columns, rows }
    rendererRef.current?.handleResize(columns, rows)
  }, [columns, rows])

  return (
    <Box flexDirection="column" height={rows} width="100%" flexShrink={0}>
      <ScrollBox
        ref={handle => {
          if (boxRef) boxRef.current = handle
        }}
        flexGrow={1}
        flexDirection="column"
        stickyScroll
      >
        <TranscriptEndContext.Provider value={transcriptEndRef}>
          {scrollable}
        </TranscriptEndContext.Provider>
      </ScrollBox>
      <Box
        ref={bottomRef}
        flexDirection="column"
        flexShrink={0}
        minHeight={MIN_BOTTOM_ROWS}
        maxHeight={rows - 2}
      >
        {pushUp}
        {bottom}
      </Box>
      {overlay != null ? (
        <Box
          ref={overlayRef}
          flexDirection="column"
          flexShrink={0}
          position="absolute"
          bottom={0}
          left={0}
          right={0}
          opaque
        >
          {overlay}
        </Box>
      ) : null}
    </Box>
  )
}

/**
 * Offset of `node` from the top of `container`, or undefined when the node is
 * not inside it.
 */
function transcriptOffset(
  node: DOMElement | null,
  container: DOMElement,
): number | undefined {
  if (!node) return
  let top = 0
  let current: DOMElement | undefined = node
  while (current && current.parentNode !== container) {
    top += current.yogaNode?.getComputedTop() ?? 0
    current = current.parentNode
  }
  return current ? top : undefined
}

/**
 * Render a ScrollBox's content offscreen and return rows [from, to), for rows
 * that never reached the screen.
 */
function renderContentRows(
  box: DOMElement,
  from: number,
  to: number,
  cols: number,
  stylePool: StylePool,
): string[] {
  const content = box.childNodes[0] as DOMElement | undefined
  if (!content) return []
  const scrollHeight = box.scrollHeight ?? 0
  if (scrollHeight <= 0 || to <= from) return []
  const ink = instances.get(process.stdout)
  if (!ink) return []
  const end = Math.ceil(to)
  // The renderer keeps at most MAX_HISTORY_LINES rows of history.
  const start = Math.max(0, Math.floor(from), end - MAX_HISTORY_LINES)
  const height = end - start
  if (height <= 0) return []
  const screen = createScreen(
    cols,
    height,
    stylePool,
    ink.getCharPool(),
    ink.getHyperlinkPool(),
  )
  const output = new Output({ width: cols, height, stylePool, screen })
  output.clip({ x1: undefined, x2: undefined, y1: 0, y2: height })
  resetLayoutShifted()
  // The offscreen pass caches offscreen positions: drop them and put the
  // content node's own entry back.
  const cached = nodeCache.get(content)
  renderNodeToOutput(content, output, {
    offsetX: 0,
    offsetY: -start,
    prevScreen: undefined,
  })
  output.unclip()
  dropSubtreeCache(content)
  if (cached) nodeCache.set(content, cached)
  const rendered = output.get()
  // The offscreen pass must not leave the node looking clean to the next frame.
  content.dirty = true
  const lines: string[] = []
  for (let row = 0; row < height; row++) {
    lines.push(rowToAnsi(rendered, stylePool, row))
  }
  return lines
}

/** Serialize the screen rows covered by a node's cached layout. */
function readNodeLines(
  frame: Frame,
  stylePool: StylePool,
  node: DOMElement | null,
): string[] {
  if (!node) return []
  const rect = nodeCache.get(node)
  if (!rect || rect.height <= 0) return []
  const lines: string[] = []
  const end = Math.min(rect.y + rect.height, frame.screen.height)
  for (let row = Math.max(0, rect.y); row < end; row++) {
    lines.push(rowToAnsi(frame.screen, stylePool, row))
  }
  return lines
}
