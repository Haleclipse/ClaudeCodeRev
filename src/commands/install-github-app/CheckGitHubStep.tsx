import React from 'react'
import { LoadingState } from '../../components/design-system/LoadingState.js'
import { Box } from '../../ink.js'

export function CheckGitHubStep() {
  return (
    <Box paddingX={2}>
      <LoadingState message="Checking GitHub CLI installation…" />
    </Box>
  )
}
