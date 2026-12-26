import * as React from 'react'
import { useState } from 'react'
import { Box, Text } from '../../ink.js'
import { logEvent } from '../../services/analytics/index.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { getFullscreenEntryPath } from '../../utils/fullscreen.js'
import {
  getInitialSettings,
  updateSettingsForSource,
} from '../../utils/settings/settings.js'
import { FullscreenUpsellAsterisk } from './FullscreenUpsellAsterisk.js'
import { shouldShowFullscreenUpsell } from './FullscreenUpsell.js'

// The notice stops once it has been shown this many times; that showing also
// writes `tui: "fullscreen"` to user settings when `tui` is unset.
const MAX_SEEN_COUNT = 5

function shouldShowFullscreenDownsell(): boolean {
  if (shouldShowFullscreenUpsell()) return false
  if (getFullscreenEntryPath() !== 'downsell_on') return false
  if ((getGlobalConfig().fullscreenDownsellSeenCount ?? 0) >= MAX_SEEN_COUNT)
    return false
  return true
}

/** Evaluated once, at mount. */
export function useShowFullscreenDownsell(): boolean {
  const [show] = useState(shouldShowFullscreenDownsell)
  return show
}

export function incrementFullscreenDownsellSeenCount(): void {
  let newCount = 0
  saveGlobalConfig(prev => {
    newCount = (prev.fullscreenDownsellSeenCount ?? 0) + 1
    return {
      ...prev,
      fullscreenDownsellSeenCount: newCount,
    }
  })
  logEvent('tengu_fullscreen_downsell_shown', {
    seen_count: newCount,
  })
  if (newCount >= MAX_SEEN_COUNT && getInitialSettings().tui === undefined) {
    const { error } = updateSettingsForSource('userSettings', {
      tui: 'fullscreen',
    })
    if (error) {
      logForDebugging(
        `fullscreen downsell graduation persist failed: ${error.message}`,
        { level: 'error' },
      )
      return
    }
    logEvent('tengu_fullscreen_downsell_persisted', {
      seen_count: newCount,
    })
  }
}

export function FullscreenDownsell(): React.ReactNode {
  return (
    <Box flexDirection="row">
      <FullscreenUpsellAsterisk />
      <Text>
        <Text color="autoAccept"> Using flicker-free rendering</Text>
        <Text dimColor> · /tui default to go back</Text>
      </Text>
    </Box>
  )
}
