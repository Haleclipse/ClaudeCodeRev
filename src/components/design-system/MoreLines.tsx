import React from 'react'
import { Text } from '../../ink.js'
import { plural } from '../../utils/stringUtils.js'
import { CtrlOToExpand } from '../CtrlOToExpand.js'

type Props = {
  count: number
  unit?: string
  expandable?: boolean
}

/** "… +N lines" line for truncated content; renders nothing for count <= 0. */
export function MoreLines({
  count,
  unit = 'line',
  expandable = false,
}: Props): React.ReactNode {
  if (count <= 0) return null
  return (
    <Text dimColor>
      {formatMoreLines(count, unit)}
      {expandable && (
        <>
          {' '}
          <CtrlOToExpand />
        </>
      )}
    </Text>
  )
}

/** Plain-string form of {@link MoreLines}, without the expand hint. */
export function formatMoreLines(count: number, unit: string = 'line'): string {
  if (count <= 0) return ''
  return `… +${count} ${plural(count, unit)}`
}
