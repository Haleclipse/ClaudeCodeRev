import figures from 'figures'
import { parse } from 'path'
import * as React from 'react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { FRAME_ICON } from '../constants/figures.js'
import { useTerminalSize } from '../hooks/useTerminalSize.js'
import { stringWidth } from '../ink/stringWidth.js'
import { Box, Link, Text, useClock } from '../ink.js'
import { useShortcutChord } from '../keybindings/useShortcutChord.js'
// Side-effect import; no visible usage.
import '../keybindings/useKeybinding.js'
// Side-effect import; no visible usage.
import '../services/analytics/featureHealth.js'
import { useAppState } from '../state/appStoreContext.js'
import { openBrowser } from '../utils/browser.js'
import { truncateToWidth } from '../utils/truncate.js'
import { KeyboardShortcutHint } from './design-system/KeyboardShortcutHint.js'
import { formatChords } from '../keybindings/chordFormat.js'
import { parseChord } from '../keybindings/parser.js'

// How long the open shortcut is offered after the links change
const OPEN_HINT_MS = 30_000
const SEPARATOR = ' · '
const SEPARATOR_WIDTH = stringWidth(SEPARATOR)
// Columns of the pointer slot in front of the icon
const POINTER_WIDTH = 2
// Columns taken by the pointer slot, the icon and its spacing
const PREFIX_WIDTH = POINTER_WIDTH + stringWidth(`${FRAME_ICON}  `)
const NAVIGATE_HINT_WIDTH = stringWidth(`←/→ to navigate${SEPARATOR}`)
const OPEN_HINT_WIDTH = stringWidth('Enter to open')

/**
 * The frame links of the footer (AppState.frameUrls): one line of names around
 * the selected one, and with `frameExpanded` the selected link's URL below.
 */
// Built but not rendered anywhere
const TerminalFrameLinks = memo(function TerminalFrameLinks() {
  const frameUrls = useAppState(s => s.frameUrls)
  const selected = useAppState(s => s.footerSelection === 'frame')
  const navPath = useAppState(s => s.frameNavPath)
  const expanded = useAppState(s => s.frameExpanded)
  const chord = useShortcutChord('app:openFrame', 'Global', 'ctrl+]')
  const { columns } = useTerminalSize()
  const [showHint, setShowHint] = useState(false)
  const hintTimerRef = useRef<(() => void) | null>(null)
  const clock = useClock()
  const entries = useMemo(() => Object.entries(frameUrls), [frameUrls])
  const current = frameLinkIndex(entries, navPath)

  useEffect(() => {
    setShowHint(true)
    hintTimerRef.current?.()
    hintTimerRef.current = clock.setTimeout(
      () => setShowHint(false),
      OPEN_HINT_MS,
    )
  }, [frameUrls, clock])
  useEffect(
    () => () => {
      hintTimerRef.current?.()
    },
    [],
  )

  const highlighted = selected || expanded ? current : null
  const expandedUrl = expanded ? entries[current]?.[1] : undefined
  const pointer = selected ? `${figures.pointer} ` : '  '
  const openHintShown = !selected && showHint && chord !== ''
  let hintWidth = 0
  if (selected) {
    hintWidth =
      OPEN_HINT_WIDTH + (entries.length > 1 ? NAVIGATE_HINT_WIDTH : 0)
  } else if (openHintShown) {
    hintWidth = stringWidth(`${formatChords([parseChord(chord)])} to open`)
  }
  // The hint is left out when it would not leave room for the name in focus
  const focused = highlighted ?? entries.length - 1
  const focusedNameWidth = stringWidth(
    parse(entries[focused]?.[0] ?? '').name,
  )
  const beforeWidth =
    focused > 0 ? stringWidth(`+${focused}`) + SEPARATOR_WIDTH : 0
  const afterWidth =
    focused < entries.length - 1
      ? SEPARATOR_WIDTH + stringWidth(`+${entries.length - 1 - focused}`)
      : 0
  const roomForHint =
    hintWidth > 0 &&
    columns -
      PREFIX_WIDTH -
      hintWidth -
      SEPARATOR_WIDTH -
      beforeWidth -
      afterWidth >=
      Math.min(focusedNameWidth, 16)
  const hint =
    roomForHint && selected ? (
      <>
        {entries.length > 1 && (
          <KeyboardShortcutHint chord={['left', 'right']} action="navigate" />
        )}
        {entries.length > 1 && SEPARATOR}
        <KeyboardShortcutHint chord="enter" action="open" />
      </>
    ) : roomForHint && openHintShown ? (
      <KeyboardShortcutHint chord={chord} action="open" />
    ) : null
  const linksWidth = Math.max(
    8,
    columns - PREFIX_WIDTH - (roomForHint ? hintWidth + SEPARATOR_WIDTH : 0),
  )
  const { visible, before, after } = fitFrameLinks(
    entries,
    linksWidth,
    highlighted,
  )

  return (
    <Box flexDirection="column" width="100%">
      <Box flexDirection="row">
        <Box flexShrink={0}>
          <Text
            color={selected ? 'claude' : undefined}
            dimColor={!selected}
          >
            {pointer}
          </Text>
          <Text color="claude">{FRAME_ICON}  </Text>
        </Box>
        {before > 0 && (
          <Box flexShrink={0}>
            <Text dimColor>
              +{before}
              {SEPARATOR}
            </Text>
          </Box>
        )}
        {visible.map(({ idx, name, url }, index) => (
          <React.Fragment key={`${idx}-${name}`}>
            {index > 0 && <Text dimColor>{SEPARATOR}</Text>}
            <FrameLink
              name={name}
              url={url}
              highlighted={idx === highlighted}
              navSelected={selected && idx === current}
            />
          </React.Fragment>
        ))}
        {after > 0 && (
          <Box flexShrink={0}>
            <Text dimColor>
              {SEPARATOR}+{after}
            </Text>
          </Box>
        )}
        {hint && (
          <Box flexShrink={0}>
            <Text dimColor>
              {SEPARATOR}
              {hint}
            </Text>
          </Box>
        )}
      </Box>
      {expandedUrl && (
        <Box paddingLeft={PREFIX_WIDTH}>
          <Link url={expandedUrl}>
            <Text dimColor>{expandedUrl}</Text>
          </Link>
        </Box>
      )}
    </Box>
  )
})

/** The index of the link `navPath` selects; the newest one when none matches. */
export function frameLinkIndex(
  entries: [string, string][],
  navPath: string | null | undefined,
): number {
  if (entries.length === 0) return 0
  if (navPath != null) {
    const index = entries.findIndex(([key]) => key === navPath)
    if (index !== -1) return index
  }
  return entries.length - 1
}

/**
 * The links that fit `maxWidth` on one line around the one in focus (the
 * newest when there is none), each with its name, and how many are left out
 * before and after them.
 */
function fitFrameLinks(
  entries: [string, string][],
  maxWidth: number,
  focus: number | null,
) {
  const count = entries.length
  if (count === 0) return { visible: [], before: 0, after: 0 }
  const links = entries.map(([key, url], idx) => ({
    idx,
    name: parse(key).name,
    url,
  }))
  const center = Math.min(Math.max(focus ?? count - 1, 0), count - 1)

  // Width of links `from`..`to` with the `+N` markers of the ones left out
  function width(from: number, to: number): number {
    let total = 0
    for (let i = from; i <= to; i++) {
      total += (i > from ? SEPARATOR_WIDTH : 0) + stringWidth(links[i]!.name)
    }
    if (from > 0) total += stringWidth(`+${from}`) + SEPARATOR_WIDTH
    if (to < count - 1) {
      total += SEPARATOR_WIDTH + stringWidth(`+${count - 1 - to}`)
    }
    return total
  }

  let start = center,
    end = center
  for (;;) {
    if (end < count - 1 && width(start, end + 1) <= maxWidth) {
      end++
      continue
    }
    if (start > 0 && width(start - 1, end) <= maxWidth) {
      start--
      continue
    }
    break
  }
  let visible = links.slice(start, end + 1)
  // Not even the focused name fits: show it cut short
  if (visible.length === 1 && width(start, end) > maxWidth) {
    const taken = width(start, end) - stringWidth(visible[0]!.name),
      nameWidth = Math.max(1, maxWidth - taken)
    visible = [
      { ...visible[0]!, name: truncateToWidth(visible[0]!.name, nameWidth) },
    ]
  }
  return { visible, before: start, after: count - 1 - end }
}

/** A link's name: clicking it opens the URL, hovering highlights it */
function FrameLink({
  name,
  url,
  highlighted,
  navSelected,
}: {
  name: string
  url: string
  highlighted: boolean
  navSelected: boolean
}) {
  const [hovered, setHovered] = useState(false)
  return (
    <Box
      flexShrink={0}
      onClick={() => void openBrowser(url)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <Text
        underline={hovered}
        inverse={navSelected}
        color={highlighted || hovered ? 'claude' : undefined}
      >
        {name}
      </Text>
    </Box>
  )
}
