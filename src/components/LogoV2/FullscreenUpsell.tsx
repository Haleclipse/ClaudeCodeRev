import * as React from 'react'
import { useState } from 'react'
import { Box, Text } from '../../ink.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { logEvent } from '../../services/analytics/index.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'
import { StatusIcon } from '../design-system/StatusIcon.js'
import { FullscreenUpsellAsterisk } from './FullscreenUpsellAsterisk.js'

// The recommendation stops once it has been shown this many times.
const MAX_SEEN_COUNT = 3

export function isFullscreenUpsellEnabled(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_ochre_hollow', false)
}

export function shouldShowFullscreenUpsell(): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_FORCE_FULLSCREEN_UPSELL)) return true
  if (isFullscreenEnvEnabled()) return false
  if (!isFullscreenUpsellEnabled()) return false
  if ((getGlobalConfig().fullscreenUpsellSeenCount ?? 0) >= MAX_SEEN_COUNT)
    return false
  return true
}

/** Evaluated once, at mount. */
export function useShowFullscreenUpsell(): boolean {
  const [show] = useState(shouldShowFullscreenUpsell)
  return show
}

export function incrementFullscreenUpsellSeenCount(): void {
  let newCount = 0
  saveGlobalConfig(prev => {
    newCount = (prev.fullscreenUpsellSeenCount ?? 0) + 1
    return {
      ...prev,
      fullscreenUpsellSeenCount: newCount,
    }
  })
  logEvent('tengu_fullscreen_upsell_shown', {
    seen_count: newCount,
  })
}

export function FullscreenUpsell(): React.ReactNode {
  return (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <FullscreenUpsellAsterisk />
        <Text>
          <Text color="autoAccept"> Try the new fullscreen renderer</Text>
          <Text dimColor> · /tui fullscreen</Text>
        </Text>
      </Box>
      <Text dimColor>{'  '}· Flicker-free output</Text>
      <Text dimColor>{'  '}· Lower memory usage in long conversations</Text>
      <Text dimColor>
        {'  '}· Mouse support — click to move your cursor or expand results
      </Text>
      <Text dimColor>{'  '}· Selected text auto-copies to your clipboard</Text>
    </Box>
  )
}

/**
 * Shown by CondensedLogo when CLAUDE_CODE_TUI_JUST_SWITCHED is set (the
 * session was restarted by /tui).
 */
export function FullscreenSwitchNotice(): React.ReactNode {
  switch (process.env.CLAUDE_CODE_TUI_JUST_SWITCHED) {
    case 'fullscreen':
      return (
        <Box flexDirection="column">
          <Text>
            <StatusIcon status="success" withSpace />
            <Text color="success">Using flicker-free rendering</Text>
            <Text dimColor> · if you want to go back, use /tui default</Text>
          </Text>
          <Text dimColor>{'  '}· Click to move your cursor in the text input</Text>
          <Text dimColor>{'  '}· Click to expand collapsed tool results</Text>
          <Text dimColor>
            {'  '}· By default, text auto-copies when you select it (/config to
            change)
          </Text>
        </Box>
      )
    case 'default':
      return <Text dimColor>Switched back to the classic renderer</Text>
    default:
      return null
  }
}
