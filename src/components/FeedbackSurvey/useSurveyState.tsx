import { randomUUID } from 'crypto'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useClock, useTimeout } from '../../ink.js'
import type { TranscriptShareResponse } from './TranscriptSharePrompt.js'
import type { FeedbackSurveyResponse } from './utils.js'

type SurveyState =
  | 'closed'
  | 'open'
  | 'pending'
  | 'thanks'
  | 'transcript_prompt'
  | 'submitting'
  | 'submitted'

// After a rating is picked, the survey stays pending this long so it can be undone
const SURVEY_UNDO_WINDOW_MS = 3000

type UseSurveyStateOptions = {
  hideThanksAfterMs: number
  /** Another survey is showing; an open survey is closed while this is true. */
  otherSurveyActive?: boolean
  /** An open survey left unanswered this long is closed. */
  autoDismissAfterMs?: number
  /** Called when autoDismissAfterMs closes the survey. */
  onAutoDismiss?: (appearanceId: string) => void | Promise<void>
  onOpen: (appearanceId: string) => void | Promise<void>
  onSelect: (
    appearanceId: string,
    selected: FeedbackSurveyResponse,
  ) => void | Promise<void>
  shouldShowTranscriptPrompt?: (selected: FeedbackSurveyResponse) => boolean
  onTranscriptPromptShown?: (
    appearanceId: string,
    surveyResponse: FeedbackSurveyResponse,
  ) => void
  onTranscriptSelect?: (
    appearanceId: string,
    selected: TranscriptShareResponse,
    surveyResponse: FeedbackSurveyResponse | null,
  ) => boolean | Promise<boolean>
}

export function useSurveyState({
  hideThanksAfterMs,
  otherSurveyActive = false,
  autoDismissAfterMs,
  onOpen,
  onSelect,
  onAutoDismiss,
  shouldShowTranscriptPrompt,
  onTranscriptPromptShown,
  onTranscriptSelect,
}: UseSurveyStateOptions): {
  state: SurveyState
  lastResponse: FeedbackSurveyResponse | null
  // The id of the current or last appearance
  appearanceId: string
  open: () => void
  handleSelect: (selected: FeedbackSurveyResponse) => void
  handleUndo: () => void
  handleTranscriptSelect: (selected: TranscriptShareResponse) => void
} {
  const clock = useClock()
  const [state, setState] = useState<SurveyState>('closed')
  const [lastResponse, setLastResponse] =
    useState<FeedbackSurveyResponse | null>(null)
  const appearanceId = useRef(randomUUID())
  const lastResponseRef = useRef<FeedbackSurveyResponse | null>(null)
  const pendingTimerRef = useRef<(() => void) | null>(null)

  useEffect(
    () => () => {
      pendingTimerRef.current?.()
    },
    [],
  )

  const showThanksThenClose = useCallback(() => {
    setState('thanks')
    clock.setTimeout(() => {
      setState('closed')
      setLastResponse(null)
    }, hideThanksAfterMs)
  }, [clock, hideThanksAfterMs])

  const showSubmittedThenClose = useCallback(() => {
    setState('submitted')
    clock.setTimeout(() => setState('closed'), hideThanksAfterMs)
  }, [clock, hideThanksAfterMs])

  const open = useCallback(() => {
    if (state !== 'closed') {
      return
    }
    setState('open')
    appearanceId.current = randomUUID()
    void onOpen(appearanceId.current)
  }, [state, onOpen])

  useEffect(() => {
    if (otherSurveyActive && state === 'open') setState('closed')
  }, [otherSurveyActive, state])

  const onAutoDismissRef = useRef(onAutoDismiss)
  onAutoDismissRef.current = onAutoDismiss
  useTimeout(
    () => {
      setState('closed')
      setLastResponse(null)
      void onAutoDismissRef.current?.(appearanceId.current)
    },
    state === 'open' && autoDismissAfterMs ? autoDismissAfterMs : null,
    [state, autoDismissAfterMs],
  )

  const submitResponse = useCallback(
    (selected: FeedbackSurveyResponse) => {
      pendingTimerRef.current = null
      // Always fire the survey response event first
      void onSelect(appearanceId.current, selected)

      if (selected === 'dismissed') {
        setState('closed')
        setLastResponse(null)
      } else if (shouldShowTranscriptPrompt?.(selected)) {
        setState('transcript_prompt')
        onTranscriptPromptShown?.(appearanceId.current, selected)
      } else {
        showThanksThenClose()
      }
    },
    [
      showThanksThenClose,
      onSelect,
      shouldShowTranscriptPrompt,
      onTranscriptPromptShown,
    ],
  )

  const handleSelect = useCallback(
    (selected: FeedbackSurveyResponse) => {
      setLastResponse(selected)
      lastResponseRef.current = selected
      if (selected === 'dismissed') {
        submitResponse(selected)
        return
      }
      setState('pending')
      pendingTimerRef.current = clock.setTimeout(
        () => submitResponse(selected),
        SURVEY_UNDO_WINDOW_MS,
      )
    },
    [clock, submitResponse],
  )

  const handleUndo = useCallback(() => {
    pendingTimerRef.current?.()
    pendingTimerRef.current = null
    setLastResponse(null)
    lastResponseRef.current = null
    setState('open')
  }, [])

  const handleTranscriptSelect = useCallback(
    (selected: TranscriptShareResponse) => {
      switch (selected) {
        case 'yes':
          setState('submitting')
          void (async () => {
            try {
              const success = await onTranscriptSelect?.(
                appearanceId.current,
                selected,
                lastResponseRef.current,
              )
              if (success) {
                showSubmittedThenClose()
              } else {
                showThanksThenClose()
              }
            } catch {
              showThanksThenClose()
            }
          })()
          break
        case 'no':
        case 'dont_ask_again':
          void onTranscriptSelect?.(
            appearanceId.current,
            selected,
            lastResponseRef.current,
          )
          showThanksThenClose()
          break
      }
    },
    [showThanksThenClose, showSubmittedThenClose, onTranscriptSelect],
  )

  return {
    state,
    lastResponse,
    appearanceId: appearanceId.current,
    open,
    handleSelect,
    handleUndo,
    handleTranscriptSelect,
  }
}
