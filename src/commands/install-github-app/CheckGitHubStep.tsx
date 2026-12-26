import React from 'react'
import { LoadingState } from '../../components/design-system/LoadingState.js'

export function CheckGitHubStep() {
  return <LoadingState message="Checking GitHub CLI installation…" />
}
