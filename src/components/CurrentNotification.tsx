import * as React from 'react'
import { Text } from '../ink.js'
import { useAppState } from '../state/appStoreContext.js'

/** The notification on screen now, if any. */
export function CurrentNotification(): React.ReactNode {
  const current = useAppState(s => s.notifications.current)
  if (!current) return null
  if ('jsx' in current) {
    return (
      <Text wrap="truncate" key={current.key}>
        {current.jsx}
      </Text>
    )
  }
  return (
    <Text color={current.color} dimColor={!current.color} wrap="truncate">
      {current.text}
    </Text>
  )
}
