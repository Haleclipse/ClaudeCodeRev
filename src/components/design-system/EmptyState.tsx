import * as React from 'react'
import { Box, Text } from '../../ink.js'

type Props = {
  children: React.ReactNode
  hint?: React.ReactNode
}

/** Dim placeholder line for an empty list, with an optional second line. */
export function EmptyState({ children, hint }: Props): React.ReactNode {
  if (!hint) {
    return <Text dimColor>{children}</Text>
  }
  return (
    <Box flexDirection="column">
      <Text dimColor>{children}</Text>
      <Text dimColor>{hint}</Text>
    </Box>
  )
}
