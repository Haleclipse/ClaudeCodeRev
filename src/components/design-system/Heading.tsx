import * as React from 'react'
import { Box, Text } from '../../ink.js'

type Props = {
  children: React.ReactNode
  subtitle?: React.ReactNode
}

/** Bold title with an optional dim subtitle below it. */
export function Heading({ children, subtitle }: Props): React.ReactNode {
  return (
    <Box flexDirection="column">
      <Text bold>{children}</Text>
      {subtitle && <Text dimColor>{subtitle}</Text>}
    </Box>
  )
}
