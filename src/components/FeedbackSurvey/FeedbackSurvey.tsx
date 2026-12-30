import React, { useRef } from 'react'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { Box, Text } from '../../ink.js'
import { usePreDispatch } from '../../keybindings/useKeybinding.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import {
  FeedbackSurveyView,
  isValidResponseInput,
} from './FeedbackSurveyView.js'
import { MemorySurveyView } from './MemorySurveyView.js'
import type { TranscriptShareResponse } from './TranscriptSharePrompt.js'
import {
  isValidResponseInput as isValidTranscriptShareInput,
  TranscriptSharePrompt,
} from './TranscriptSharePrompt.js'
import { useDebouncedDigitInput } from './useDebouncedDigitInput.js'
import { useEffortLevelMetadata } from './useEffortLevelMetadata.js'
import type { MemoryEvaluation } from './useMemorySurvey.js'
import type { FeedbackSurveyResponse } from './utils.js'

type Props = {
  state:
    | 'closed'
    | 'open'
    | 'pending'
    | 'thanks'
    | 'transcript_prompt'
    | 'submitting'
    | 'submitted'
  lastResponse: FeedbackSurveyResponse | null
  handleSelect: (selected: FeedbackSurveyResponse) => void
  handleUndo: () => void
  handleTranscriptSelect?: (selected: TranscriptShareResponse) => void
  inputValue: string
  setInputValue: (value: string) => void
  onRequestFeedback?: () => void
  message?: string
  /** Memory survey only: show this evaluation instead of the question. */
  memoryEvaluation?: MemoryEvaluation
  /** Also accept "4: Unsure". @default false */
  showNotSure?: boolean
}

export function FeedbackSurvey({
  state,
  lastResponse,
  handleSelect,
  handleUndo,
  handleTranscriptSelect,
  inputValue,
  setInputValue,
  onRequestFeedback,
  message,
  memoryEvaluation,
  showNotSure = false,
}: Props): React.ReactNode {
  if (state === 'closed') {
    return null
  }

  if (state === 'pending') {
    return <FeedbackSurveyPending lastResponse={lastResponse} onUndo={handleUndo} />
  }

  if (state === 'thanks') {
    return (
      <FeedbackSurveyThanks
        lastResponse={lastResponse}
        inputValue={inputValue}
        setInputValue={setInputValue}
        onRequestFeedback={onRequestFeedback}
      />
    )
  }

  if (state === 'submitted') {
    return (
      <Box marginTop={1}>
        <Text color="success">
          {'\u2713'} Thanks for sharing your transcript!
        </Text>
      </Box>
    )
  }

  if (state === 'submitting') {
    return (
      <Box marginTop={1}>
        <Text dimColor>Sharing transcript{'\u2026'}</Text>
      </Box>
    )
  }

  if (state === 'transcript_prompt') {
    if (!handleTranscriptSelect) {
      return null
    }
    // Hide prompt if user is typing non-response characters
    if (inputValue && !isValidTranscriptShareInput(inputValue.toLowerCase())) {
      return null
    }
    return (
      <TranscriptSharePrompt
        onSelect={handleTranscriptSelect}
        inputValue={inputValue}
        setInputValue={setInputValue}
      />
    )
  }

  // state === 'open'
  // Hide the survey if the user is typing anything other than a survey response.
  // This prevents the survey from showing up when the user is typing a message,
  // which can result in accidental survey submissions (e.g. "s3cmd").
  if (inputValue && !isValidResponseInput(inputValue, showNotSure)) {
    return null
  }

  if (memoryEvaluation) {
    return (
      <MemorySurveyView
        evaluation={memoryEvaluation}
        onSelect={handleSelect}
        inputValue={inputValue}
        setInputValue={setInputValue}
      />
    )
  }

  return (
    <FeedbackSurveyView
      onSelect={handleSelect}
      inputValue={inputValue}
      setInputValue={setInputValue}
      message={message}
      showNotSure={showNotSure}
    />
  )
}

const RESPONSE_LABELS = {
  bad: 'Bad',
  fine: 'Fine',
  good: 'Good',
  not_sure: 'Unsure',
} as const

type PendingProps = {
  lastResponse: FeedbackSurveyResponse | null
  onUndo: () => void
}

function FeedbackSurveyPending({
  lastResponse,
  onUndo,
}: PendingProps): React.ReactNode {
  usePreDispatch((_input, key) => {
    if (key.escape) {
      onUndo()
      return true
    }
  })

  const label =
    lastResponse && lastResponse !== 'dismissed'
      ? RESPONSE_LABELS[lastResponse]
      : ''

  return (
    <Box marginTop={1}>
      <Text dimColor>
        Feedback: <Text color="text">{label}</Text> ·{' '}
        <KeyboardShortcutHint chord="escape" action="undo" />
      </Text>
    </Box>
  )
}

type ThanksProps = {
  lastResponse: FeedbackSurveyResponse | null
  inputValue: string
  setInputValue: (value: string) => void
  onRequestFeedback?: () => void
}

const isFollowUpDigit = (char: string): char is '1' => char === '1'

function FeedbackSurveyThanks({
  lastResponse,
  inputValue,
  setInputValue,
  onRequestFeedback,
}: ThanksProps): React.ReactNode {
  const showFollowUp = onRequestFeedback && lastResponse === 'good'
  const effortMetadata = useEffortLevelMetadata()
  const effortMetadataRef = useRef(effortMetadata)
  effortMetadataRef.current = effortMetadata

  // Listen for "1" keypress to launch /feedback
  useDebouncedDigitInput({
    inputValue,
    setInputValue,
    isValidDigit: isFollowUpDigit,
    enabled: Boolean(showFollowUp),
    once: true,
    mountDelayMs: 0,
    onDigit: () => {
      logEvent('tengu_feedback_survey_event', {
        ...effortMetadataRef.current,
        event_type:
          'followup_accepted' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        response:
          lastResponse as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      onRequestFeedback?.()
    },
  })

  const feedbackCommand =
    "external" === 'ant' ? '/issue' : '/feedback'

  return (
    <Box marginTop={1} flexDirection="column">
      <Text color="success">Thanks for the feedback!</Text>
      {showFollowUp ? (
        <Text dimColor>
          (Optional) Press [<Text color="ansi:cyan">1</Text>] to tell us what
          went well {' \u00b7 '}
          {feedbackCommand}
        </Text>
      ) : lastResponse === 'bad' ? (
        <Text dimColor>Use /issue to report model behavior issues.</Text>
      ) : (
        <Text dimColor>
          Use {feedbackCommand} to share detailed feedback anytime.
        </Text>
      )}
    </Box>
  )
}
