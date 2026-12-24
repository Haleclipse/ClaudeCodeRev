// Memory write survey: shows the oldest queued memory write with a countdown;
// the user keeps it or undoes it, and it is kept when the time runs out.

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  countMemoryWriteLines,
  formatMemoryWriteForSummary,
  getMemoryWriteSurveyConfig,
  isMemoryWriteSurveyEnabled,
  isMemoryWriteSurveyForced,
  type MemoryWriteRecord,
  removeFromMemoryWriteQueue,
  undoMemoryWrite,
} from '../../memdir/memoryReviewSurvey.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { queryWithModel } from '../../services/api/claude.js'
import { useAppState, useSetAppState } from '../../state/appStoreContext.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage } from '../../utils/errors.js'
import { extractTextContent } from '../../utils/messages.js'
import { getModelStrings } from '../../utils/model/modelStrings.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { logOTelEvent } from '../../utils/telemetry/events.js'

const MEMORY_WRITE_SURVEY_EVENT = 'tengu_memory_write_survey_event'
// The remaining seconds show once this few are left
const COUNTDOWN_VISIBLE_SEC = 5
const SUMMARY_SYSTEM_PROMPT = asSystemPrompt([
  'You write one-sentence confirmation summaries for an Approve/Reject dialog.',
])
const SUMMARY_USER_PROMPT = `Summarize this memory file update in one short sentence (≤120 chars) for a confirmation dialog. State what was recorded or changed; no preamble.

`

export type MemoryWriteOutcome = 'approve' | 'reject' | 'timeout'

export type MemoryWriteSurveyState = {
  state: 'closed' | 'open'
  record: MemoryWriteRecord | null
  summary: string | null
  lineCount: number
  summaryLineThreshold: number
  countdownSec: number | null
  handleOutcome: (outcome: MemoryWriteOutcome) => void
}

const CLOSED_SURVEY: MemoryWriteSurveyState = {
  state: 'closed',
  record: null,
  summary: null,
  lineCount: 0,
  summaryLineThreshold: 0,
  countdownSec: null,
  handleOutcome: () => {},
}

export function useMemoryWriteSurvey({
  hasActivePrompt,
  otherSurveyActive,
}: {
  hasActivePrompt: boolean
  otherSurveyActive: boolean
}): MemoryWriteSurveyState {
  const next = useAppState(s => s.memoryWriteQueue?.[0] ?? null)
  const queueDepth = useAppState(s => s.memoryWriteQueue?.length ?? 0)
  const setAppState = useSetAppState()
  const [shown, setShown] = useState<{
    record: MemoryWriteRecord
    lineCount: number
  } | null>(null)
  const [summary, setSummary] = useState<string | null>(null)
  const [countdownSec, setCountdownSec] = useState<number | null>(null)
  const [retryTick, setRetryTick] = useState(0)
  const lastClosedAtRef = useRef(0)
  const countdownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const summaryAbortRef = useRef<AbortController | null>(null)
  const [config] = useState(getMemoryWriteSurveyConfig)
  const [forced] = useState(isMemoryWriteSurveyForced)

  const logSurveyEvent = useCallback(
    (
      eventType: MemoryWriteOutcome | 'appeared',
      record: MemoryWriteRecord,
      details: {
        lineCount: number
        wasSummarized: boolean
        queueDepth: number
      },
    ) => {
      logEvent(MEMORY_WRITE_SURVEY_EVENT, {
        event_type:
          eventType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        appearance_id:
          record.id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        memory_type:
          record.memoryType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        is_edit: record.isEdit,
        line_count: details.lineCount,
        was_summarized: details.wasSummarized,
        queue_depth: details.queueDepth,
      })
      void logOTelEvent('feedback_survey', {
        event_type: eventType,
        appearance_id: record.id,
        survey_type: 'memory_write',
      })
    },
    [],
  )

  const dequeue = useCallback(
    (id: string) => {
      setAppState(prev => {
        const queue = prev.memoryWriteQueue ?? []
        const rest = removeFromMemoryWriteQueue(queue, id)
        return rest === queue ? prev : { ...prev, memoryWriteQueue: [...rest] }
      })
    },
    [setAppState],
  )

  const close = useCallback(
    (id: string) => {
      if (countdownTimerRef.current) {
        clearInterval(countdownTimerRef.current)
        countdownTimerRef.current = null
      }
      summaryAbortRef.current?.abort()
      summaryAbortRef.current = null
      setShown(null)
      setSummary(null)
      setCountdownSec(null)
      lastClosedAtRef.current = Date.now()
      dequeue(id)
    },
    [dequeue],
  )

  const handleOutcome = useCallback(
    (outcome: MemoryWriteOutcome) => {
      if (!shown) return
      logSurveyEvent(outcome, shown.record, {
        lineCount: shown.lineCount,
        wasSummarized: summary !== null,
        queueDepth,
      })
      if (outcome === 'reject') void undoMemoryWrite(shown.record)
      close(shown.record.id)
    },
    [shown, summary, queueDepth, logSurveyEvent, close],
  )
  // The countdown timer calls the latest handleOutcome
  const handleOutcomeRef = useRef(handleOutcome)
  handleOutcomeRef.current = handleOutcome

  useEffect(() => {
    if (shown || !next) return
    if (hasActivePrompt || otherSurveyActive) return
    if (!isMemoryWriteSurveyEnabled()) {
      dequeue(next.id)
      return
    }
    const sinceLastClosed = Date.now() - lastClosedAtRef.current
    if (!forced && sinceLastClosed < config.throttleMs) {
      const timer = setTimeout(
        setTick => setTick(tick => tick + 1),
        config.throttleMs - sinceLastClosed,
        setRetryTick,
      )
      return () => clearTimeout(timer)
    }
    const lineCount = countMemoryWriteLines(next)
    setShown({ record: next, lineCount })
    logSurveyEvent('appeared', next, {
      lineCount,
      wasSummarized: false,
      queueDepth,
    })
    const deadline = Date.now() + config.timeoutMs
    countdownTimerRef.current = setInterval(
      (endsAt, outcomeRef, setSecondsLeft) => {
        const secondsLeft = Math.ceil((endsAt - Date.now()) / 1000)
        if (secondsLeft <= 0) {
          outcomeRef.current('timeout')
          return
        }
        if (secondsLeft <= COUNTDOWN_VISIBLE_SEC) {
          setSecondsLeft(prev => (prev === secondsLeft ? prev : secondsLeft))
        }
      },
      1000,
      deadline,
      handleOutcomeRef,
      setCountdownSec,
    )
    if (lineCount > config.summaryLineThreshold) {
      const controller = new AbortController()
      summaryAbortRef.current = controller
      void summarizeMemoryWrite(next, controller.signal).then(text => {
        if (!controller.signal.aborted && text) setSummary(text)
      })
    }
  }, [
    shown,
    next,
    hasActivePrompt,
    otherSurveyActive,
    queueDepth,
    forced,
    config,
    retryTick,
    logSurveyEvent,
    dequeue,
  ])

  useEffect(
    () => () => {
      if (countdownTimerRef.current) clearInterval(countdownTimerRef.current)
      summaryAbortRef.current?.abort()
    },
    [],
  )

  if (!shown) return CLOSED_SURVEY
  return {
    state: 'open',
    record: shown.record,
    summary,
    lineCount: shown.lineCount,
    summaryLineThreshold: config.summaryLineThreshold,
    countdownSec,
    handleOutcome,
  }
}

async function summarizeMemoryWrite(
  record: MemoryWriteRecord,
  signal: AbortSignal,
): Promise<string | null> {
  if (isEssentialTrafficOnly()) return null
  try {
    const response = await queryWithModel({
      systemPrompt: SUMMARY_SYSTEM_PROMPT,
      userPrompt: SUMMARY_USER_PROMPT + formatMemoryWriteForSummary(record),
      signal,
      options: {
        model: getModelStrings().sonnet46,
        querySource: 'memory_write_survey_summarize',
        agents: [],
        isNonInteractiveSession: true,
        hasAppendSystemPrompt: false,
        mcpTools: [],
        maxOutputTokensOverride: 150,
        enablePromptCaching: false,
      },
    })
    return extractTextContent(response.message.content, ' ').trim() || null
  } catch (error) {
    logForDebugging(
      `[memoryWriteSurvey] summarize failed: ${errorMessage(error)}`,
    )
    return null
  }
}
