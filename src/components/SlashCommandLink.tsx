import React, { useState } from 'react'
import { Box, Text } from '../ink.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { getSlashCommandSubmitCallback } from '../utils/promptSlashSubmit.js'

type Props = {
  command: string
}

export function SlashCommandLink({ command }: Props): React.ReactNode {
  const submitCommand = getSlashCommandSubmitCallback()
  const [hovered, setHovered] = useState(false)
  if (!submitCommand) {
    return <Text underline={true}>/{command}</Text>
  }
  return (
    <Box
      onClick={() => {
        logEvent('tengu_slash_link_clicked', {
          command:
            command as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        submitCommand(command)
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <Text underline={true} bold={hovered}>
        /{command}
      </Text>
    </Box>
  )
}
