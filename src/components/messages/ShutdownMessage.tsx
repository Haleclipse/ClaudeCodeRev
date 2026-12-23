import * as React from 'react'
import { Box, Text } from '../../ink.js'
import {
  isShutdownApproved,
  isShutdownRejected,
  isShutdownRequest,
  type ShutdownRejectedMessage,
  type ShutdownRequestMessage,
} from '../../utils/teammateMailbox.js'
import { DashedBox } from '../design-system/DashedBox.js'
import { RoundedBox } from '../design-system/RoundedBox.js'

type ShutdownRequestProps = {
  request: ShutdownRequestMessage
}

/**
 * Renders a shutdown request with a warning-colored border.
 */
export function ShutdownRequestDisplay({
  request,
}: ShutdownRequestProps): React.ReactNode {
  const title = `Shutdown request from ${request.from}`
  return (
    <Box flexDirection="column" marginY={1}>
      <RoundedBox color="warning" title={title}>
        {request.reason && <Text>Reason: {request.reason}</Text>}
      </RoundedBox>
    </Box>
  )
}

type ShutdownRejectedProps = {
  response: ShutdownRejectedMessage
}

/**
 * Renders a shutdown rejected message with a subtle (grey) border.
 */
export function ShutdownRejectedDisplay({
  response,
}: ShutdownRejectedProps): React.ReactNode {
  const title = `Shutdown rejected by ${response.from}`
  return (
    <Box flexDirection="column" marginY={1}>
      <RoundedBox color="subtle" title={title}>
        <DashedBox>
          <Text>Reason: {response.reason}</Text>
        </DashedBox>
        <Text dimColor>
          Teammate is continuing to work. You may request shutdown again later.
        </Text>
      </RoundedBox>
    </Box>
  )
}

/**
 * Try to parse and render a shutdown message from raw content.
 * Returns the rendered component if it's a shutdown message, null otherwise.
 */
export function tryRenderShutdownMessage(
  content: string,
): React.ReactNode | null {
  const request = isShutdownRequest(content)
  if (request) {
    return <ShutdownRequestDisplay request={request} />
  }

  // Shutdown approved is handled inline by the caller — skip it here
  if (isShutdownApproved(content)) {
    return null
  }

  const rejected = isShutdownRejected(content)
  if (rejected) {
    return <ShutdownRejectedDisplay response={rejected} />
  }

  return null
}

/**
 * Get a brief summary text for a shutdown message.
 * Used in places like the inbox queue where we want a short description.
 * Returns null if the content is not a shutdown message.
 */
export function getShutdownMessageSummary(content: string): string | null {
  const request = isShutdownRequest(content)
  if (request) {
    return `[Shutdown Request from ${request.from}]${request.reason ? ` ${request.reason}` : ''}`
  }

  const approved = isShutdownApproved(content)
  if (approved) {
    return `[Shutdown Approved] ${approved.from} is now exiting`
  }

  const rejected = isShutdownRejected(content)
  if (rejected) {
    return `[Shutdown Rejected] ${rejected.from}: ${rejected.reason}`
  }

  return null
}
