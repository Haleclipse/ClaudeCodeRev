import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { TEARDROP_ASTERISK } from '../../constants/figures.js'
import { Box, Text, useAnimationFrame } from '../../ink.js'
import { getInitialSettings } from '../../utils/settings/settings.js'
import { hueToRgb, toRGBColor } from '../Spinner/utils.js'

// One full hue rotation takes this long.
const HUE_CYCLE_MS = 1500
// The animation stops after this many hue rotations.
const MAX_CYCLES = 2
const ANIMATION_STOP_MS = HUE_CYCLE_MS * MAX_CYCLES
const STATIC_COLOR = toRGBColor({ r: 153, g: 153, b: 153 })

/**
 * Asterisk whose color cycles through the hues. Static gray when the
 * prefersReducedMotion setting is on, and after ANIMATION_STOP_MS.
 */
export function FullscreenUpsellAsterisk({
  char = TEARDROP_ASTERISK,
}: {
  char?: string
}): React.ReactNode {
  // Read once at mount — no useSettings() subscription.
  const [initialReducedMotion] = useState(
    () => getInitialSettings().prefersReducedMotion ?? false,
  )
  const [stopped, setStopped] = useState(initialReducedMotion)
  const startTimeRef = useRef<number | null>(null)
  const [ref, time] = useAnimationFrame(stopped ? null : 50)

  useEffect(() => {
    if (stopped) return
    const timer = setTimeout(setStopped, ANIMATION_STOP_MS, true)
    return () => clearTimeout(timer)
  }, [stopped])

  if (stopped) {
    return (
      <Box ref={ref}>
        <Text color={STATIC_COLOR}>{char}</Text>
      </Box>
    )
  }
  if (startTimeRef.current === null) startTimeRef.current = time
  const elapsed = time - startTimeRef.current
  const hue = ((elapsed / HUE_CYCLE_MS) * 360) % 360
  return (
    <Box ref={ref}>
      <Text color={toRGBColor(hueToRgb(hue))}>{char}</Text>
    </Box>
  )
}
