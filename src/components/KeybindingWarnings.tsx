import React from 'react'
import { Box, Text } from '../ink.js'
import {
  defaultKeybindingLoaderStore,
  getKeybindingsPath,
  isKeybindingCustomizationEnabled,
} from '../keybindings/loadUserBindings.js'
import { StatusIcon } from './design-system/StatusIcon.js'

/**
 * Displays keybinding validation warnings in the UI.
 * Similar to McpParsingWarnings, this provides persistent visibility
 * of configuration issues.
 *
 * Only shown when keybinding customization is enabled (ant users + feature gate).
 */
export function KeybindingWarnings(): React.ReactNode {
  // Only show warnings when keybinding customization is enabled
  if (!isKeybindingCustomizationEnabled()) {
    return null
  }

  const warnings = defaultKeybindingLoaderStore.warnings

  if (warnings.length === 0) {
    return null
  }

  // Errors first
  const sorted = [...warnings].sort((a, b) =>
    a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1,
  )
  const hasErrors = sorted[0]?.severity === 'error'

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text>
        <StatusIcon status={hasErrors ? 'error' : 'warning'} withSpace />
        <Text bold>Keybinding configuration issues</Text>
        <Text dimColor> · {getKeybindingsPath()}</Text>
      </Text>
      {sorted.map((warning, i) => (
        <Box key={i} flexDirection="column">
          <Text>
            └{' '}
            <Text color={warning.severity === 'error' ? 'error' : 'warning'}>
              {warning.message}
            </Text>
          </Text>
          {warning.suggestion && (
            <Text dimColor>
              {'  └ '}
              {warning.suggestion}
            </Text>
          )}
        </Box>
      ))}
    </Box>
  )
}
