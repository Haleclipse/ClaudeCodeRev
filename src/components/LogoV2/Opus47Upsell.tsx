import * as React from 'react'
import { useState } from 'react'
import { Box, Text } from '../../ink.js'
import { logEvent } from '../../services/analytics/index.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { truncate } from '../../utils/format.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import type { FeedConfig } from './Feed.js'

const MAX_SEEN_COUNT = 12

function shouldShowOpus47Upsell(): boolean {
  if (getAPIProvider() !== 'firstParty') return false
  if ((getGlobalConfig().opus47LaunchSeenCount ?? 0) >= MAX_SEEN_COUNT)
    return false
  return true
}

export function useShowOpus47Upsell(): boolean {
  const [show] = useState(() => shouldShowOpus47Upsell())
  return show
}

export function incrementOpus47UpsellSeenCount(): void {
  saveGlobalConfig(prev => ({
    ...prev,
    opus47LaunchSeenCount: (prev.opus47LaunchSeenCount ?? 0) + 1,
  }))
  logEvent('tengu_opus47_launch_shown', {})
}

const UPSELL_TEXT =
  'Welcome to Opus 4.7 xhigh! · /effort to tune speed vs. intelligence'
const UPSELL_HIGHLIGHT = 'Welcome to Opus 4.7 xhigh!'

type Props = { maxWidth?: number }

export function Opus47Upsell({ maxWidth }: Props): React.ReactNode {
  const text = maxWidth ? truncate(UPSELL_TEXT, maxWidth) : UPSELL_TEXT
  const highlightLen = UPSELL_HIGHLIGHT.length
  if (highlightLen < text.length) {
    return (
      <Text dimColor>
        <Text color="claude">{text.slice(0, highlightLen)}</Text>
        {text.slice(highlightLen)}
      </Text>
    )
  }
  return (
    <Text dimColor>
      <Text color="claude">{text}</Text>
    </Text>
  )
}

export function createOpus47Feed(): FeedConfig {
  return {
    title: 'Opus 4.7 is here',
    lines: [],
    customContent: {
      content: (
        <Box marginY={1}>
          <Text bold color="claude">
            Welcome to Opus 4.7 xhigh!
          </Text>
        </Box>
      ),
      width: 48,
    },
    footer: '/effort to tune speed vs. intelligence',
  }
}
