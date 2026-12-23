import * as React from 'react'
import { Markdown } from '../../components/Markdown.js'
import { Box, Text } from '../../ink.js'
import { jsonParse } from '../../utils/slowOperations.js'
import {
  type IdleNotificationMessage,
  isIdleNotification,
  isPlanApprovalRequest,
  isPlanApprovalResponse,
  type PlanApprovalRequestMessage,
  type PlanApprovalResponseMessage,
} from '../../utils/teammateMailbox.js'
import { DashedBox } from '../design-system/DashedBox.js'
import { RoundedBox } from '../design-system/RoundedBox.js'
import { getShutdownMessageSummary } from './ShutdownMessage.js'
import { getTaskAssignmentSummary } from './TaskAssignmentMessage.js'

type PlanApprovalRequestProps = {
  request: PlanApprovalRequestMessage
}

/**
 * Renders a plan approval request with a planMode-colored border,
 * showing the plan content and instructions for approving/rejecting.
 */
export function PlanApprovalRequestDisplay({
  request,
}: PlanApprovalRequestProps): React.ReactNode {
  const title = `Plan Approval Request from ${request.from}`
  return (
    <Box flexDirection="column" marginY={1}>
      <RoundedBox color="planMode" title={title}>
        <DashedBox>
          <Markdown>{request.planContent}</Markdown>
        </DashedBox>
        <Text dimColor>Plan file: {request.planFilePath}</Text>
      </RoundedBox>
    </Box>
  )
}

type PlanApprovalResponseProps = {
  response: PlanApprovalResponseMessage
  senderName: string
}

/**
 * Renders a plan approval response with a success (green) or error (red) border.
 */
export function PlanApprovalResponseDisplay({
  response,
  senderName,
}: PlanApprovalResponseProps): React.ReactNode {
  if (response.approved) {
    const title = `✓ Plan Approved by ${senderName}`
    return (
      <Box flexDirection="column" marginY={1}>
        <RoundedBox color="success" title={title}>
          <Text>
            You can now proceed with implementation. Your plan mode
            restrictions have been lifted.
          </Text>
        </RoundedBox>
      </Box>
    )
  }

  const title = `✗ Plan Rejected by ${senderName}`
  return (
    <Box flexDirection="column" marginY={1}>
      <RoundedBox color="error" title={title}>
        {response.feedback && (
          <DashedBox>
            <Text>Feedback: {response.feedback}</Text>
          </DashedBox>
        )}
        <Text dimColor>
          Please revise your plan based on the feedback and call ExitPlanMode
          again.
        </Text>
      </RoundedBox>
    </Box>
  )
}

/**
 * Try to parse and render a plan approval message from raw content.
 * Returns the rendered component if it's a plan approval message, null otherwise.
 */
export function tryRenderPlanApprovalMessage(
  content: string,
  senderName: string,
): React.ReactNode | null {
  const request = isPlanApprovalRequest(content)
  if (request) {
    return <PlanApprovalRequestDisplay request={request} />
  }

  const response = isPlanApprovalResponse(content)
  if (response) {
    return (
      <PlanApprovalResponseDisplay
        response={response}
        senderName={senderName}
      />
    )
  }

  return null
}

/**
 * Get a brief summary text for a plan approval message.
 * Used in places like the inbox queue where we want a short description.
 * Returns null if the content is not a plan approval message.
 */
function getPlanApprovalSummary(content: string): string | null {
  const request = isPlanApprovalRequest(content)
  if (request) {
    return `[Plan Approval Request from ${request.from}]`
  }

  const response = isPlanApprovalResponse(content)
  if (response) {
    if (response.approved) {
      return '[Plan Approved] You can now proceed with implementation'
    } else {
      return `[Plan Rejected] ${response.feedback || 'Please revise your plan'}`
    }
  }

  return null
}

/**
 * Get a brief summary text for an idle notification.
 */
function getIdleNotificationSummary(msg: IdleNotificationMessage): string {
  const parts: string[] = ['Agent idle']
  if (msg.completedTaskId) {
    const status = msg.completedStatus || 'completed'
    parts.push(`Task ${msg.completedTaskId} ${status}`)
  }
  if (msg.summary) {
    parts.push(`Last DM: ${msg.summary}`)
  }
  return parts.join(' · ')
}

/**
 * Format teammate message content for display.
 * If it's a structured message (plan approval, shutdown, or idle), returns a formatted summary.
 * Otherwise returns the original content.
 */
export function formatTeammateMessageContent(content: string): string {
  const planSummary = getPlanApprovalSummary(content)
  if (planSummary) {
    return planSummary
  }

  const shutdownSummary = getShutdownMessageSummary(content)
  if (shutdownSummary) {
    return shutdownSummary
  }

  const idleMsg = isIdleNotification(content)
  if (idleMsg) {
    return getIdleNotificationSummary(idleMsg)
  }

  const taskAssignmentSummary = getTaskAssignmentSummary(content)
  if (taskAssignmentSummary) {
    return taskAssignmentSummary
  }

  // Check for teammate_terminated message
  try {
    const parsed = jsonParse(content) as { type?: string; message?: string }
    if (parsed?.type === 'teammate_terminated' && parsed.message) {
      return parsed.message
    }
  } catch {
    // Not JSON
  }

  return content
}
