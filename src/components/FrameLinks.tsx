import { parse } from 'path'
import * as React from 'react'
import { memo, useEffect, useRef, useState } from 'react'
import { FRAME_ICON } from '../constants/figures.js'
import { useTerminalSize } from '../hooks/useTerminalSize.js'
import { stringWidth } from '../ink/stringWidth.js'
import { Box, Link, Text } from '../ink.js'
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

/**
 * The newest links that fit `maxWidth` on one line, oldest first, each with its
 * name, and how many older ones are left out.
 */
function fitFrameLinks(entries: [string, string][], maxWidth: number) {
  const separatorWidth = stringWidth(SEPARATOR)
  const visible: [string, string, string][] = []
  let width = 0
  for (let i = entries.length - 1; i >= 0; i--) {
    const [key, url] = entries[i]!,
      name = parse(key).name,
      gap = visible.length > 0 ? separatorWidth : 0,
      countWidth = i > 0 ? stringWidth(`+${i}${SEPARATOR}`) : 0
    if (width + gap + stringWidth(name) + countWidth > maxWidth) break
    width += gap + stringWidth(name)
    visible.unshift([key, url, name])
  }
  // Not even the newest name fits: show it cut short
  if (visible.length === 0 && entries.length > 0) {
    const [key, url] = entries.at(-1)!,
      rest = entries.length - 1,
      countWidth = rest > 0 ? stringWidth(`+${rest}${SEPARATOR}`) : 0,
      nameWidth = Math.max(1, maxWidth - countWidth)
    visible.push([key, url, truncateToWidth(parse(key).name, nameWidth)])
  }
  return { visible, hidden: entries.length - visible.length }
}

/** A link's name: clicking it opens the URL, hovering highlights it */
function FrameLink({ name, url }: { name: string; url: string }) {
  const [hovered, setHovered] = useState(false)
  return (
    <Box
      flexShrink={0}
      onClick={() => void openBrowser(url)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <Text underline={hovered} color={hovered ? 'claude' : undefined}>
        {name}
      </Text>
    </Box>
  )
}

// How long the open shortcut is offered after the links change
const OPEN_HINT_MS = 30_000
const SEPARATOR = ' · '
const FRAME_PREFIX = `${FRAME_ICON}  `

/**
 * The frame links of the footer (AppState.frameUrls): one line of the newest
 * names, or with `expanded` one row per link with its URL.
 */
export const FrameLinks = memo(function FrameLinks({
  expanded,
}: {
  expanded: boolean
}) {
  const frameUrls = useAppState(s => s.frameUrls)
  const openChord = useShortcutChord('app:openFrame', 'Global', 'ctrl+]')
  const { columns } = useTerminalSize()
  const [showHint, setShowHint] = useState(false)
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const entries = Object.entries(frameUrls)

  useEffect(() => {
    setShowHint(true)
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
    hintTimerRef.current = setTimeout(
      (set: (value: boolean) => void) => set(false),
      OPEN_HINT_MS,
      setShowHint,
    )
  }, [frameUrls])
  useEffect(
    () => () => {
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
    },
    [],
  )

  if (!expanded) {
    const prefixWidth = stringWidth(FRAME_PREFIX)
    const hintShown = showHint && openChord !== ''
    const hintWidth = hintShown
      ? stringWidth(
          `${SEPARATOR}${formatChords([parseChord(openChord)])} to open frame`,
        )
      : 0
    const maxWidth = Math.floor(columns / 2) - prefixWidth
    const alone = fitFrameLinks(entries, maxWidth)
    const besideHint = hintShown
      ? fitFrameLinks(entries, maxWidth - hintWidth)
      : null
    // The hint shares the line when that costs no link
    const hintInline =
      besideHint !== null &&
      besideHint.hidden === alone.hidden &&
      besideHint.visible[0]?.[2] === alone.visible[0]?.[2]
    const { visible, hidden } = hintInline ? besideHint : alone
    return (
      <Box flexDirection="column">
        <Box flexDirection="row">
          <Box flexShrink={0}>
            <Text color="claude">{FRAME_PREFIX}</Text>
          </Box>
          {hidden > 0 && (
            <Box flexShrink={0}>
              <Text dimColor>
                +{hidden}
                {SEPARATOR}
              </Text>
            </Box>
          )}
          {visible.map(([key, url, name], index) => (
            <React.Fragment key={key}>
              {index > 0 && <Text dimColor>{SEPARATOR}</Text>}
              <FrameLink name={name} url={url} />
            </React.Fragment>
          ))}
          {hintInline && (
            <Box flexShrink={0}>
              <Text dimColor>
                {SEPARATOR}
                <KeyboardShortcutHint chord={openChord} action="open frame" />
              </Text>
            </Box>
          )}
        </Box>
        {hintShown && !hintInline && (
          <Box flexShrink={0} paddingLeft={prefixWidth}>
            <Text dimColor>
              <KeyboardShortcutHint chord={openChord} action="open frame" />
            </Text>
          </Box>
        )}
      </Box>
    )
  }

  return (
    <Box flexDirection="column" alignItems="flex-end" width={columns - 4}>
      {entries.map(([key, url]) => (
        <Box key={key} flexDirection="row">
          <Box flexShrink={0}>
            <Text color="claude">{FRAME_PREFIX}</Text>
          </Box>
          <Box flexDirection="column" flexGrow={1}>
            <FrameLink name={parse(key).name} url={url} />
            <Link url={url}>
              <Text dimColor>{url}</Text>
            </Link>
          </Box>
        </Box>
      ))}
      <Text dimColor>
        {'   '}
        /hide-frame to hide
      </Text>
    </Box>
  )
})
