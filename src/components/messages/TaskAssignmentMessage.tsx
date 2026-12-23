import * as React from 'react'
import { Box, Text } from '../../ink.js'
import {
  isTaskAssignment,
  type TaskAssignmentMessage,
} from '../../utils/teammateMailbox.js'
import { RoundedBox } from '../design-system/RoundedBox.js'

type Props = {
  assignment: TaskAssignmentMessage
}

/**
 * Renders a task assignment with a cyan border (team-related color).
 */
export function TaskAssignmentDisplay({ assignment }: Props): React.ReactNode {
  return (
    <Box flexDirection="column" marginY={1}>
      <RoundedBox
        color="cyan_FOR_SUBAGENTS_ONLY"
        title={`Task #${assignment.taskId} assigned by ${assignment.assignedBy}`}
      >
        <Text bold>{assignment.subject}</Text>
        {assignment.description && (
          <Text dimColor>{assignment.description}</Text>
        )}
      </RoundedBox>
    </Box>
  )
}

/**
 * Try to parse and render a task assignment message from raw content.
 */
export function tryRenderTaskAssignmentMessage(
  content: string,
): React.ReactNode | null {
  const assignment = isTaskAssignment(content)
  if (assignment) {
    return <TaskAssignmentDisplay assignment={assignment} />
  }
  return null
}

/**
 * Get a brief summary text for a task assignment message.
 */
export function getTaskAssignmentSummary(content: string): string | null {
  const assignment = isTaskAssignment(content)
  if (assignment) {
    return `[Task Assigned] #${assignment.taskId} - ${assignment.subject}`
  }
  return null
}
