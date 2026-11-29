import * as React from 'react'
import { Box, Text } from '../../ink.js'
import { STATUS_CONFIG, type Status, StatusIcon } from './StatusIcon.js'

type Props = {
  status: Status
  children: React.ReactNode
}

/**
 * A status line: the StatusIcon in a 2-cell column, then the text in the
 * status color (dim when the status has no color).
 */
export function StatusRow({ status, children }: Props): React.ReactNode {
  const { color } = STATUS_CONFIG[status]
  return (
    <Box flexDirection="row">
      <Box width={2} flexShrink={0}>
        <StatusIcon status={status} />
      </Box>
      <Box flexGrow={1} flexShrink={1}>
        <Text color={color} dimColor={!color}>
          {children}
        </Text>
      </Box>
    </Box>
  )
}
