import * as React from 'react'
import type {
  CommandResultDisplay,
  LocalJSXCommandContext,
} from '../../commands.js'
import { Feedback } from '../../components/Feedback.js'
import { getFeedbackAvailability } from '../../services/feedback.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import type { Message } from '../../types/message.js'

// Shared function to render the Feedback component
export function renderFeedbackComponent(
  onDone: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void,
  abortSignal: AbortSignal,
  messages: Message[],
  initialDescription: string = '',
  backgroundTasks: {
    [taskId: string]: {
      type: string
      identity?: { agentId: string }
      messages?: Message[]
    }
  } = {},
  mode: 'post' | 'bundle' = 'post',
): React.ReactNode {
  return (
    <Feedback
      abortSignal={abortSignal}
      messages={messages}
      initialDescription={initialDescription}
      onDone={onDone}
      backgroundTasks={backgroundTasks}
      mode={mode}
    />
  )
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
  args?: string,
): Promise<React.ReactNode> {
  const availability = getFeedbackAvailability()
  if (availability.kind === 'disabled') {
    onDone(availability.reason)
    return null
  }
  const initialDescription = args || ''
  return renderFeedbackComponent(
    onDone,
    context.abortController.signal,
    context.messages,
    initialDescription,
    {},
    availability.kind,
  )
}
