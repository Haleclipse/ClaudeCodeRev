import * as React from 'react'
import { useInputValue } from '../PromptInput/promptInputValueStore.js'
import { FeedbackSurvey } from './FeedbackSurvey.js'

type FeedbackSurveyProps = React.ComponentProps<typeof FeedbackSurvey>
type SurveyState = FeedbackSurveyProps['state']

type Survey = Pick<
  FeedbackSurveyProps,
  'state' | 'lastResponse' | 'handleSelect' | 'handleUndo' | 'handleTranscriptSelect'
>

type ActiveSurvey = 'postCompact' | 'memory' | 'feedback' | 'frustration'

type Props = {
  postCompactSurvey: Pick<
    Survey,
    'state' | 'lastResponse' | 'handleSelect' | 'handleUndo'
  >
  memorySurvey: Survey
  feedbackSurvey: Survey
  frustrationDetection: Pick<Survey, 'state' | 'handleTranscriptSelect'>
  setInputValue: (value: string) => void
  handleSurveyRequestFeedback: () => void
  feedbackOnRequestFeedback: (() => void) | undefined
}

/**
 * Picks the one survey to show: post-compact, then memory, then feedback, then
 * frustration; null when all are closed.
 */
function getActiveSurvey(states: Record<ActiveSurvey, SurveyState>): ActiveSurvey | null {
  if (states.postCompact !== 'closed') return 'postCompact'
  if (states.memory !== 'closed') return 'memory'
  if (states.feedback !== 'closed') return 'feedback'
  if (states.frustration !== 'closed') return 'frustration'
  return null
}

/** Renders only the active survey (see getActiveSurvey). */
export function ActiveFeedbackSurvey({
  postCompactSurvey,
  memorySurvey,
  feedbackSurvey,
  frustrationDetection,
  setInputValue,
  handleSurveyRequestFeedback,
  feedbackOnRequestFeedback,
}: Props): React.ReactNode {
  const inputValue = useInputValue()
  const activeSurvey = getActiveSurvey({
    postCompact: postCompactSurvey.state,
    memory: memorySurvey.state,
    feedback: feedbackSurvey.state,
    frustration: frustrationDetection.state,
  })
  switch (activeSurvey) {
    case 'postCompact':
      return (
        <FeedbackSurvey
          state={postCompactSurvey.state}
          lastResponse={postCompactSurvey.lastResponse}
          handleSelect={postCompactSurvey.handleSelect}
          handleUndo={postCompactSurvey.handleUndo}
          inputValue={inputValue}
          setInputValue={setInputValue}
          onRequestFeedback={handleSurveyRequestFeedback}
        />
      )
    case 'memory':
      return (
        <FeedbackSurvey
          state={memorySurvey.state}
          lastResponse={memorySurvey.lastResponse}
          handleSelect={memorySurvey.handleSelect}
          handleUndo={memorySurvey.handleUndo}
          handleTranscriptSelect={memorySurvey.handleTranscriptSelect}
          inputValue={inputValue}
          setInputValue={setInputValue}
          onRequestFeedback={handleSurveyRequestFeedback}
          message="How well did Claude use its memory? (optional)"
          memoryEvaluation={memorySurvey.evaluation ?? undefined}
          showNotSure
        />
      )
    case 'feedback':
      return (
        <FeedbackSurvey
          state={feedbackSurvey.state}
          lastResponse={feedbackSurvey.lastResponse}
          handleSelect={feedbackSurvey.handleSelect}
          handleUndo={feedbackSurvey.handleUndo}
          handleTranscriptSelect={feedbackSurvey.handleTranscriptSelect}
          inputValue={inputValue}
          setInputValue={setInputValue}
          onRequestFeedback={feedbackOnRequestFeedback}
        />
      )
    case 'frustration':
      // Frustration-triggered transcript sharing prompt
      return (
        <FeedbackSurvey
          state={frustrationDetection.state}
          lastResponse={null}
          handleSelect={() => {}}
          handleUndo={() => {}}
          handleTranscriptSelect={frustrationDetection.handleTranscriptSelect}
          inputValue={inputValue}
          setInputValue={setInputValue}
        />
      )
    case null:
      return null
    default:
      return null
  }
}
