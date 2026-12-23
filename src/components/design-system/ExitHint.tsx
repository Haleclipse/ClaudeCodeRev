import * as React from 'react'
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js'
import { Text } from '../../ink.js'

type Props = {
  children: React.ReactNode
}

/**
 * Dim footer text that gives way to "Press <key> again to exit" while a
 * Ctrl+C / Ctrl+D exit is pending.
 */
export function ExitHint({ children }: Props): React.ReactNode {
  const { pending, keyName } = useExitOnCtrlCDWithKeybindings()
  return (
    <Text dimColor>
      {pending ? `Press ${keyName} again to exit` : children}
    </Text>
  )
}
