import figures from 'figures'
import * as React from 'react'
import { Box, Text } from '../../ink.js'
import type { Theme } from '../../utils/theme.js'

type Props = {
  children: React.ReactNode
  color?: keyof Theme
}

/**
 * A list row with a fixed two-column bullet; wrapped content lines hang under
 * the content column.
 */
export function BulletItem({ children, color }: Props): React.ReactNode {
  return (
    <Box flexDirection="row">
      <Box width={2} flexShrink={0}>
        <Text>{figures.bullet}</Text>
      </Box>
      <Box flexGrow={1} flexShrink={1}>
        <Text color={color}>{children}</Text>
      </Box>
    </Box>
  )
}
