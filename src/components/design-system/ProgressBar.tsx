import React from 'react'
import { Text } from '../../ink.js'
import type { Theme } from '../../utils/theme.js'

type Props = {
  /**
   * How much progress to display, between 0 and 1 inclusive
   */
  ratio: number // [0, 1]

  /**
   * How many characters wide to draw the progress bar
   */
  width: number // how many characters wide

  /**
   * Optional color for the filled portion of the bar
   */
  fillColor?: keyof Theme

  /**
   * Optional color for the empty portion of the bar
   */
  emptyColor?: keyof Theme

  /**
   * "block" fills with eighth blocks over the empty color as background;
   * "pill" draws a parallelogram per cell
   */
  variant?: 'block' | 'pill'
}

const BLOCKS = [' ', '▏', '▎', '▍', '▌', '▋', '▊', '▉', '█']
const PILL_FILLED = '▰'
const PILL_EMPTY = '▱'

const renderBlocks = (ratio: number, width: number): string => {
  const whole = Math.floor(ratio * width)
  const segments = [BLOCKS.at(-1)!.repeat(whole)]
  if (whole < width) {
    const remainder = ratio * width - whole
    const middle = Math.floor(remainder * (BLOCKS.length - 1))
    segments.push(BLOCKS[middle]!)

    const empty = width - whole - 1
    if (empty > 0) {
      segments.push(BLOCKS[0]!.repeat(empty))
    }
  }
  return segments.join('')
}

const clampRatio = (ratio: number): number => Math.min(1, Math.max(0, ratio))

export function ProgressBar({
  ratio: inputRatio,
  width,
  fillColor,
  emptyColor,
  variant = 'block',
}: Props): React.ReactNode {
  const ratio = clampRatio(inputRatio)
  if (variant === 'pill') {
    const filled = Math.round(ratio * width)
    return (
      <Text>
        <Text color={fillColor}>{PILL_FILLED.repeat(filled)}</Text>
        <Text color={emptyColor} dimColor={emptyColor === undefined}>
          {PILL_EMPTY.repeat(width - filled)}
        </Text>
      </Text>
    )
  }

  return (
    <Text color={fillColor} backgroundColor={emptyColor}>
      {renderBlocks(ratio, width)}
    </Text>
  )
}
