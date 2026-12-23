import React from 'react'
import { Box } from '../../ink.js'

type Props = {
  children: React.ReactNode
  paddingX?: number
  marginTop?: number
  marginBottom?: number
}

/** Box with dashed top and bottom borders only. */
export function DashedBox({
  children,
  paddingX = 1,
  marginTop,
  marginBottom,
}: Props): React.ReactNode {
  return (
    <Box
      borderStyle="dashed"
      borderColor="subtle"
      borderLeft={false}
      borderRight={false}
      flexDirection="column"
      // Necessary for Windows Terminal to render properly
      overflow="hidden"
      paddingX={paddingX}
      marginTop={marginTop}
      marginBottom={marginBottom}
    >
      {children}
    </Box>
  )
}
