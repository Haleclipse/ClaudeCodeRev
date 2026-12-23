import * as React from 'react'
import type { Color } from '../../ink/styles.js'
import type { Theme } from '../../utils/theme.js'
import Text, { type Props as TextProps } from './ThemedText.js'

type Props = {
  children: React.ReactNode
  /** Background color (theme key). */
  color?: keyof Theme
  /** Text color. Defaults to inverseText when `color` is set. */
  textColor?: keyof Theme | Color
  /** One space on each side of the content. */
  padded?: boolean
  bold?: boolean
  wrap?: TextProps['wrap']
}

/** Label on a colored background. */
export function Badge({
  children,
  color,
  textColor,
  padded,
  bold,
  wrap,
}: Props): React.ReactNode {
  const pad = padded ? ' ' : ''
  const resolvedTextColor = textColor ?? (color ? 'inverseText' : undefined)
  return (
    <Text
      backgroundColor={color}
      color={resolvedTextColor}
      bold={bold}
      wrap={wrap}
    >
      {pad}
      {children}
      {pad}
    </Text>
  )
}
