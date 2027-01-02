import * as React from 'react'
import { Box, Text, useResolvedTheme } from '../../ink.js'
import type { Theme } from '../../utils/theme.js'
import {
  getDefaultCharacters,
  interpolateColor,
  parseRGB,
  toRGBColor,
} from './utils.js'

const DEFAULT_CHARACTERS = getDefaultCharacters()

const SPINNER_FRAMES = [
  ...DEFAULT_CHARACTERS,
  ...[...DEFAULT_CHARACTERS].reverse(),
]

const REDUCED_MOTION_DOT = '●'
const REDUCED_MOTION_CYCLE_MS = 2000 // 2-second cycle: 1s visible, 1s dim
const ERROR_RED = { r: 171, g: 43, b: 63 }
// Color blend amounts are rounded to this many steps, to limit the number of
// distinct colors drawn
const INTENSITY_STEPS = 8

type Props = {
  frame: number
  messageColor: keyof Theme
  stalledIntensity?: number
  thinkingIntensity?: number
  reducedMotion?: boolean
  time?: number
}

export function SpinnerGlyph({
  frame,
  messageColor,
  stalledIntensity = 0,
  thinkingIntensity = 0,
  reducedMotion = false,
  time = 0,
}: Props): React.ReactNode {
  const theme = useResolvedTheme()

  // Reduced motion: slowly flashing orange dot
  if (reducedMotion) {
    const isDim = Math.floor(time / (REDUCED_MOTION_CYCLE_MS / 2)) % 2 === 1
    const color = thinkingIntensity > 0 ? 'warning' : messageColor
    const shouldBold = thinkingIntensity >= 0.5
    return (
      <Box flexWrap="wrap" height={1} width={2}>
        <Text color={color} dimColor={isDim} bold={shouldBold}>
          {REDUCED_MOTION_DOT}
        </Text>
      </Box>
    )
  }

  const spinnerChar = SPINNER_FRAMES[frame % SPINNER_FRAMES.length]

  // Smoothly interpolate from current color to red when stalled
  if (stalledIntensity > 0) {
    const baseColorStr = theme[messageColor]
    const baseRGB = baseColorStr ? parseRGB(baseColorStr) : null

    if (baseRGB) {
      const amount = stalledIntensity
      const interpolated = interpolateColor(
        baseRGB,
        ERROR_RED,
        quantizeIntensity(amount),
      )
      return (
        <Box flexWrap="wrap" height={1} width={2}>
          <Text color={toRGBColor(interpolated)}>{spinnerChar}</Text>
        </Box>
      )
    }

    // Fallback for ANSI themes
    const color = stalledIntensity > 0.5 ? 'error' : messageColor
    return (
      <Box flexWrap="wrap" height={1} width={2}>
        <Text color={color}>{spinnerChar}</Text>
      </Box>
    )
  }

  // While thinking runs long, the glyph turns toward the warning color
  if (thinkingIntensity > 0) {
    const baseColorStr = theme[messageColor]
    const baseRGB = baseColorStr ? parseRGB(baseColorStr) : null
    const warningRGB = parseRGB(theme.warning)
    const bold = thinkingIntensity >= 0.5

    if (baseRGB && warningRGB) {
      const amount = thinkingIntensity
      const interpolated = interpolateColor(
        baseRGB,
        warningRGB,
        quantizeIntensity(amount),
      )
      return (
        <Box flexWrap="wrap" height={1} width={2}>
          <Text bold={bold} color={toRGBColor(interpolated)}>
            {spinnerChar}
          </Text>
        </Box>
      )
    }

    const color = thinkingIntensity > 0.5 ? 'warning' : messageColor
    return (
      <Box flexWrap="wrap" height={1} width={2}>
        <Text bold={bold} color={color}>
          {spinnerChar}
        </Text>
      </Box>
    )
  }

  return (
    <Box flexWrap="wrap" height={1} width={2}>
      <Text color={messageColor}>{spinnerChar}</Text>
    </Box>
  )
}

function quantizeIntensity(amount: number): number {
  return Math.round(amount * INTENSITY_STEPS) / INTENSITY_STEPS
}
