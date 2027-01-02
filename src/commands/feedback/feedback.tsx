import * as React from 'react'
import type {
  CommandResultDisplay,
  LocalJSXCommandContext,
} from '../../commands.js'
import { Feedback } from '../../components/Feedback.js'
import { getFeedbackAvailability } from '../../services/feedback.js'
import type { BackgroundTasks } from '../../services/recentSessionTranscripts.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import type { Message } from '../../types/message.js'
import type { FileStateCache } from '../../utils/fileStateCache.js'
import { takeSurveyFeedbackSource } from './surveyFeedbackSource.js'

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
  readFileState?: FileStateCache,
): React.ReactNode {
  const availability = getFeedbackAvailability()
  if (availability.kind === 'disabled') {
    onDone(availability.reason)
    return null
  }
  const source = takeSurveyFeedbackSource() ?? undefined
  return (
    <Feedback
      abortSignal={abortSignal}
      messages={messages}
      initialDescription={initialDescription}
      onDone={onDone}
      backgroundTasks={backgroundTasks}
      mode={availability.kind}
      readFileState={readFileState}
      surveyFeedbackSource={source}
    />
  )
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
  args?: string,
): Promise<React.ReactNode> {
  // `public` is accepted and means no description
  const description = args?.trim() === 'public' ? '' : args || ''
  return renderFeedbackComponent(
    onDone,
    context.abortController.signal,
    context.messages,
    description,
    { ...context.taskRegistry.all() } as BackgroundTasks,
    context.readFileState,
  )
}
