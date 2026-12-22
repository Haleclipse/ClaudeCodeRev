import React from 'react'
import { Box, Text } from '../../ink.js'
import { SandboxManager } from '../../utils/sandbox/sandbox-adapter.js'
import { StatusIcon } from '../design-system/StatusIcon.js'
import { Tree } from '../design-system/Tree.js'

export function SandboxDoctorSection(): React.ReactNode {
  if (!SandboxManager.isSupportedPlatform()) {
    return null
  }

  if (!SandboxManager.isSandboxEnabledInSettings()) {
    return null
  }

  if (!SandboxManager.isPlatformInEnabledList()) {
    return null
  }

  const depCheck = SandboxManager.checkDependencies()
  const hasErrors = depCheck.errors.length > 0
  const hasWarnings = depCheck.warnings.length > 0

  if (!hasErrors && !hasWarnings) {
    return null
  }

  const statusColor = hasErrors ? ('error' as const) : ('warning' as const)
  const statusText = hasErrors
    ? 'Missing dependencies'
    : 'Available (with warnings)'

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text>
        <StatusIcon status={hasErrors ? 'error' : 'warning'} withSpace />
        <Text bold>Sandbox</Text>
      </Text>
      <Tree variant="tree">
        <Tree.Node>
          <Text>
            Status: <Text color={statusColor}>{statusText}</Text>
          </Text>
        </Tree.Node>
        {depCheck.errors.map((e, i) => (
          <Tree.Node key={i} color="error">
            {e}
          </Tree.Node>
        ))}
        {depCheck.warnings.map((w, i) => (
          <Tree.Node key={i} color="warning">
            {w}
          </Tree.Node>
        ))}
        {hasErrors && (
          <Tree.Node dimColor>Run /sandbox for install instructions</Tree.Node>
        )}
      </Tree>
    </Box>
  )
}
