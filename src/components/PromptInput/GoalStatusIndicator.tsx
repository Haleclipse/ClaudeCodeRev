import chalk from 'chalk'
import React, { useEffect, useMemo, useState } from 'react'
import { useInterval } from 'usehooks-ts'
import { GOAL_ICON } from '../../constants/figures.js'
import { Box, Text } from '../../ink.js'
import { useAppState } from '../../state/appStoreContext.js'
import { formatDuration } from '../../utils/format.js'
import { useResolvedTheme } from '../design-system/ThemeProvider.js'
import { parseRGB, toRGBColor } from '../Spinner/utils.js'

/** Frames in one breath of the indicator, its period and its depth. */
const PULSE_FRAMES = 20
const PULSE_PERIOD_MS = 4000
const PULSE_DEPTH = 0.18

type Props = {
  /** Whether something precedes it in the footer */
  withSeparator: boolean
}

/** The footer's "/goal active" indicator, shown while a goal is set. */
export function GoalStatusIndicator({
  withSeparator,
}: Props): React.ReactNode {
  const setAt = useAppState(s => s.activeGoal?.setAt)
  const active = setAt !== undefined

  // Re-render on each whole second of the elapsed time in the first minute,
  // then on each whole minute
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (setAt === undefined) return
    const elapsed = Date.now() - setAt
    const step = elapsed < 60_000 ? 1000 : 60_000
    const delay = step - (elapsed % step)
    const timer = setTimeout(set => set(n => n + 1), delay, setTick)
    return () => clearTimeout(timer)
  }, [setAt, tick])

  // The permission color breathing, when the terminal can show the shades
  const theme = useResolvedTheme()
  const pulseColors = useMemo(() => {
    if (chalk.level < 3) return null
    const rgb = parseRGB(theme.permission)
    if (!rgb) return null
    return Array.from({ length: PULSE_FRAMES }, (_, i) => {
      const dip =
        PULSE_DEPTH *
        (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / PULSE_FRAMES))
      const brightness = 1 - dip
      return toRGBColor({
        r: Math.round(rgb.r * brightness),
        g: Math.round(rgb.g * brightness),
        b: Math.round(rgb.b * brightness),
      })
    })
  }, [theme.permission])

  const [frame, setFrame] = useState(0)
  useInterval(
    () => setFrame(f => (f + 1) % PULSE_FRAMES),
    active && pulseColors ? PULSE_PERIOD_MS / PULSE_FRAMES : null,
  )

  if (!active) return null

  // Shown from the first second on
  const elapsedMs = Date.now() - setAt
  const elapsed =
    elapsedMs < 1000
      ? ''
      : ` (${formatDuration(elapsedMs, { mostSignificantOnly: true })})`

  return (
    <Box flexShrink={0}>
      {withSeparator ? <Text dimColor> · </Text> : null}
      <Text color={pulseColors?.[frame] ?? 'permission'}>
        {GOAL_ICON} /goal active{elapsed}
      </Text>
    </Box>
  )
}
