import React from 'react'
import { BLACK_CIRCLE } from '../../constants/figures.js'
import { Box, Text } from '../../ink.js'
import { AttachmentList } from '../BriefTool/UI.js'
import type { Output } from './SendUserFileTool.js'

export function renderToolUseMessage(): React.ReactNode {
  return ''
}

export function renderToolResultMessage(output: Output): React.ReactNode {
  return (
    <Box flexDirection="row" marginTop={1}>
      <Box minWidth={2}>
        <Text color="text">{BLACK_CIRCLE}</Text>
      </Box>
      <Box flexDirection="column">
        {output.caption ? <Text>{output.caption}</Text> : null}
        <AttachmentList attachments={output.attachments} />
      </Box>
    </Box>
  )
}
