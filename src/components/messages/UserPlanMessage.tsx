import * as React from 'react'
import { Box } from '../../ink.js'
import { RoundedBox } from '../design-system/RoundedBox.js'
import { Markdown } from '../Markdown.js'

type Props = {
  addMargin: boolean
  planContent: string
}

export function UserPlanMessage({
  addMargin,
  planContent,
}: Props): React.ReactNode {
  return (
    <Box marginTop={addMargin ? 1 : 0}>
      <RoundedBox color="planMode" title="Plan to implement">
        <Markdown>{planContent}</Markdown>
      </RoundedBox>
    </Box>
  )
}
