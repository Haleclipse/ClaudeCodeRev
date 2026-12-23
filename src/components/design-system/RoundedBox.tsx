import React from 'react'
import type { Theme } from '../../utils/theme.js'
import ThemedBox from './ThemedBox.js'
import ThemedText from './ThemedText.js'

type Props = {
  children: React.ReactNode
  color?: keyof Theme
  title?: React.ReactNode
}

/** Round-bordered box with an optional bold title line in the border color. */
export function RoundedBox({
  children,
  color,
  title,
}: Props): React.ReactNode {
  return (
    <ThemedBox
      borderStyle="round"
      borderColor={color}
      flexDirection="column"
      paddingX={1}
      gap={title ? 1 : 0}
    >
      {title && (
        <ThemedText bold color={color}>
          {title}
        </ThemedText>
      )}
      {children}
    </ThemedBox>
  )
}
