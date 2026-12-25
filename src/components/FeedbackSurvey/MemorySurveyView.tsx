import React from 'react'
import { Text } from '../../ink.js'
import { useAppState } from '../../state/appStoreContext.js'
import { truncateToLines } from '../../utils/stringUtils.js'
import { FeedbackSurveyView } from './FeedbackSurveyView.js'
import type { MemoryEvaluation } from './useMemorySurvey.js'
import type { FeedbackSurveyResponse } from './utils.js'

const PROMPT = 'Did this memory help? (optional)'
// Summary lines shown when not verbose
const SUMMARY_MAX_LINES = 4

type Props = {
  evaluation: MemoryEvaluation
  onSelect: (option: FeedbackSurveyResponse) => void
  inputValue: string
  setInputValue: (value: string) => void
  mountDelayMs?: number
}

/**
 * Memory survey backed by a judge's evaluation: the evaluation's
 * memory_impact_summary followed by a dim "Did this memory help? (optional)".
 */
export function MemorySurveyView({
  evaluation,
  onSelect,
  inputValue,
  setInputValue,
  mountDelayMs,
}: Props): React.ReactNode {
  const verbose = useAppState(s => s.verbose)
  const summary = evaluation.memory_impact_summary?.trim()
  const shownSummary =
    summary && !verbose ? truncateToLines(summary, SUMMARY_MAX_LINES) : summary
  return (
    <FeedbackSurveyView
      onSelect={onSelect}
      inputValue={inputValue}
      setInputValue={setInputValue}
      message={
        shownSummary ? (
          <>
            {shownSummary} <Text dimColor>{PROMPT}</Text>
          </>
        ) : (
          PROMPT
        )
      }
      messageBold={false}
      mountDelayMs={mountDelayMs}
      showNotSure
    />
  )
}
