import * as React from 'react'
import { Text } from '../../ink.js'

type Props = {
  added: number
  removed: number
  bold?: boolean
}

/**
 * "+N -M" in the diff word colors. A side that is zero is left out, and nothing
 * renders when both are.
 */
export function DiffStat({ added, removed, bold }: Props): React.ReactNode {
  if (added === 0 && removed === 0) return null
  return (
    <Text>
      {added > 0 && (
        <Text color="diffAddedWord" bold={bold}>
          +{added}
        </Text>
      )}
      {added > 0 && removed > 0 && ' '}
      {removed > 0 && (
        <Text color="diffRemovedWord" bold={bold}>
          -{removed}
        </Text>
      )}
    </Text>
  )
}
