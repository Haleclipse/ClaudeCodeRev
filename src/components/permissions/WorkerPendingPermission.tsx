import * as React from 'react'
import { Box, Text } from '../../ink.js'
import {
  getAgentName,
  getTeammateColor,
  getTeamName,
} from '../../utils/teammate.js'
import { RoundedBox } from '../design-system/RoundedBox.js'
import { Spinner } from '../Spinner.js'
import { WorkerBadge } from './WorkerBadge.js'

type Props = {
  toolName: string
  description: string
}

/**
 * Visual indicator shown on workers while waiting for leader to approve a permission request.
 * Displays the pending tool with a spinner and information about what's being requested.
 */
export function WorkerPendingPermission({
  toolName,
  description,
}: Props): React.ReactNode {
  const teamName = getTeamName()
  const agentName = getAgentName()
  const agentColor = getTeammateColor()

  return (
    <RoundedBox color="warning">
      {/* In the body, not the title: the title renders inside Text, which
          can't hold the Spinner's Box */}
      <Box>
        <Spinner />
        <Text bold color="warning">
          {' '}
          Waiting for team lead approval
        </Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {agentName && agentColor && (
          <Box marginBottom={1}>
            <WorkerBadge name={agentName} color={agentColor} />
          </Box>
        )}

        <Box>
          <Text dimColor>Tool: </Text>
          <Text>{toolName}</Text>
        </Box>

        <Box>
          <Text dimColor>Action: </Text>
          <Text>{description}</Text>
        </Box>

        {teamName && (
          <Box marginTop={1}>
            <Text dimColor>
              Permission request sent to team {'"'}
              {teamName}
              {'"'} leader
            </Text>
          </Box>
        )}
      </Box>
    </RoundedBox>
  )
}
