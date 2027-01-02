import React, { useRef } from 'react'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { setSurveyFeedbackSource } from '../../commands/feedback/surveyFeedbackSource.js'
import { Box, Text } from '../../ink.js'
import { usePreDispatch } from '../../keybindings/useKeybinding.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import { useEffortLevelMetadata } from './effortLevelMetadata.js'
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
import type { MemoryEvaluation } from './useMemorySurvey.js'
import type { FeedbackSurveyResponse } from './utils.js'

type SurveyType = 'post_compact' | 'memory' | 'session'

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
  onRequestFeedback?: (command: string) => void
  /** The current appearance, passed on with a follow-up to /feedback */
  appearanceId?: string
  surveyType?: SurveyType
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
  appearanceId,
  surveyType,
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
        appearanceId={appearanceId}
        surveyType={surveyType}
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
  onRequestFeedback?: (command: string) => void
  appearanceId?: string
  surveyType?: SurveyType
}

const isFollowUpDigit = (char: string): char is '1' => char === '1'

// What the follow-up after each response offers to do
const FOLLOW_UP_PHRASES = {
  good: 'tell us what went well',
  bad: 'tell us what went wrong',
  fine: 'tell us more',
  not_sure: 'tell us more',
} as const

function FeedbackSurveyThanks({
  lastResponse,
  inputValue,
  setInputValue,
  onRequestFeedback,
  appearanceId,
  surveyType,
}: ThanksProps): React.ReactNode {
  const response =
    lastResponse && lastResponse !== 'dismissed' ? lastResponse : null
  const feedbackCommand = response
    ? "external" === 'ant'
      ? '/issue'
      : '/feedback'
    : null
  const isFeedbackCommandDisabled =
    isEnvTruthy(process.env.DISABLE_FEEDBACK_COMMAND) ||
    isEnvTruthy(process.env.DISABLE_BUG_COMMAND)
  // A follow-up to /feedback is not offered while the command is disabled
  const isFollowUpDisabled =
    feedbackCommand === '/feedback' && isFeedbackCommandDisabled
  const showFollowUp = Boolean(
    onRequestFeedback && response && !isFollowUpDisabled,
  )
  const effortMetadata = useEffortLevelMetadata()
  const effortMetadataRef = useRef(effortMetadata)
  effortMetadataRef.current = effortMetadata

  // Listen for "1" keypress to launch /feedback
  useDebouncedDigitInput({
    inputValue,
    setInputValue,
    isValidDigit: isFollowUpDigit,
    enabled: showFollowUp,
    once: true,
    mountDelayMs: 0,
    onDigit: () => {
      logEvent('tengu_feedback_survey_event', {
        ...effortMetadataRef.current,
        event_type:
          'followup_accepted' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        response:
          lastResponse as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ...(appearanceId && {
          appearance_id:
            appearanceId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(surveyType && {
          survey_type:
            surveyType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
      })
      if (
        response &&
        feedbackCommand === '/feedback' &&
        appearanceId &&
        surveyType
      ) {
        setSurveyFeedbackSource({
          appearanceId,
          response,
          surveyType,
          setAt: Date.now(),
        })
      }
      if (feedbackCommand) onRequestFeedback?.(feedbackCommand)
    },
  })

  return (
    <Box marginTop={1} flexDirection="column">
      <Text color="success">Thanks for the feedback!</Text>
      {showFollowUp && response && feedbackCommand ? (
        <Text dimColor>
          (Optional) Press [<Text color="ansi:cyan">1</Text>] to{' '}
          {FOLLOW_UP_PHRASES[response]}
          {' \u00b7 '}
          {feedbackCommand}
        </Text>
      ) : isFeedbackCommandDisabled ? null : (
        <Text dimColor>Use /feedback to share detailed feedback anytime.</Text>
      )}
    </Box>
  )
}
