import * as React from 'react'
import { useInputValue } from '../PromptInput/promptInputValueStore.js'
import { FeedbackSurvey } from './FeedbackSurvey.js'
import { MemoryWriteSurveyView } from './MemoryWriteSurveyView.js'
import type { MemoryWriteSurveyState } from './useMemoryWriteSurvey.js'

type FeedbackSurveyProps = React.ComponentProps<typeof FeedbackSurvey>
type SurveyState = FeedbackSurveyProps['state']

type Survey = Pick<
  FeedbackSurveyProps,
  | 'state'
  | 'lastResponse'
  | 'appearanceId'
  | 'handleSelect'
  | 'handleUndo'
  | 'handleTranscriptSelect'
>

type ActiveSurvey =
  | 'memoryWrite'
  | 'postCompact'
  | 'memory'
  | 'feedback'
  | 'frustration'

type Props = {
  memoryWriteSurvey: MemoryWriteSurveyState
  postCompactSurvey: Pick<
    Survey,
    'state' | 'lastResponse' | 'appearanceId' | 'handleSelect' | 'handleUndo'
  >
  memorySurvey: Survey
  feedbackSurvey: Survey
  frustrationDetection: Pick<Survey, 'state' | 'handleTranscriptSelect'>
  setInputValue: (value: string) => void
  handleSurveyRequestFeedback: (command: string) => void
  feedbackOnRequestFeedback: ((command: string) => void) | undefined
}

/**
 * Picks the one survey to show: memory write, then post-compact, then memory,
 * then feedback, then frustration; null when all are closed.
 */
export function getActiveSurvey(
  states: Record<ActiveSurvey, SurveyState>,
): ActiveSurvey | null {
  if (states.memoryWrite !== 'closed') return 'memoryWrite'
  if (states.postCompact !== 'closed') return 'postCompact'
  if (states.memory !== 'closed') return 'memory'
  if (states.feedback !== 'closed') return 'feedback'
  if (states.frustration !== 'closed') return 'frustration'
  return null
}

/** Renders only the active survey (see getActiveSurvey). */
export function ActiveFeedbackSurvey({
  memoryWriteSurvey,
  postCompactSurvey,
  memorySurvey,
  feedbackSurvey,
  frustrationDetection,
  setInputValue,
  handleSurveyRequestFeedback,
  feedbackOnRequestFeedback,
}: Props): React.ReactNode {
  const inputValue = useInputValue()
  // Gated; contents not visible. The branch only keeps the memo cache slots it
  // takes in the bundle
  if (!!(0 as number)) {
    return [inputValue]
  }
  const activeSurvey = getActiveSurvey({
    memoryWrite: memoryWriteSurvey.state,
    postCompact: postCompactSurvey.state,
    memory: memorySurvey.state,
    feedback: feedbackSurvey.state,
    frustration: frustrationDetection.state,
  })
  switch (activeSurvey) {
    case 'memoryWrite':
      if (!memoryWriteSurvey.record) return null
      return (
        <MemoryWriteSurveyView
          record={memoryWriteSurvey.record}
          summary={memoryWriteSurvey.summary}
          summaryLineThreshold={memoryWriteSurvey.summaryLineThreshold}
          countdownSec={memoryWriteSurvey.countdownSec}
          onOutcome={memoryWriteSurvey.handleOutcome}
          inputValue={inputValue}
          setInputValue={setInputValue}
        />
      )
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
          appearanceId={postCompactSurvey.appearanceId}
          surveyType="post_compact"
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
          appearanceId={memorySurvey.appearanceId}
          surveyType="memory"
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
          appearanceId={feedbackSurvey.appearanceId}
          surveyType="session"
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
