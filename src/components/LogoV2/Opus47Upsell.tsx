import * as React from 'react'
import { useState } from 'react'
import { stringWidth } from '../../ink/stringWidth.js'
import { Text } from '../../ink.js'
import { logEvent } from '../../services/analytics/index.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { truncate } from '../../utils/format.js'
import { getAPIProvider } from '../../utils/model/providers.js'

const MAX_SEEN_COUNT = 5

function shouldShowOpus47Upsell(): boolean {
  if (getAPIProvider() !== 'firstParty') return false
  const config = getGlobalConfig()
  if (config.unpinOpus47LaunchEffort) return false
  if ((config.opus47LaunchSeenCount ?? 0) >= MAX_SEEN_COUNT) return false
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

const XHIGH_WELCOME = 'Welcome to Opus 4.7 xhigh!'
const XHIGH_AVAILABLE = 'Opus 4.7 xhigh is now available!'

type Props = {
  maxWidth?: number
  isOnOpus47: boolean
}

export function Opus47Upsell({
  maxWidth,
  isOnOpus47,
}: Props): React.ReactNode {
  const headline = isOnOpus47 ? XHIGH_WELCOME : XHIGH_AVAILABLE
  const tail = isOnOpus47
    ? ' · /effort to tune speed vs. intelligence'
    : ' · /model to switch'
  const headlineWidth = stringWidth(headline)
  if (maxWidth && maxWidth <= headlineWidth) {
    return (
      <Text color="claude" bold>
        {truncate(headline, maxWidth)}
      </Text>
    )
  }
  const visibleTail = maxWidth ? truncate(tail, maxWidth - headlineWidth) : tail
  return (
    <Text dimColor>
      <Text color="claude" bold>
        {headline}
      </Text>
      {visibleTail}
    </Text>
  )
}
