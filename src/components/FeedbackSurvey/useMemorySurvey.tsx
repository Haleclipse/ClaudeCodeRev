import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isFeedbackSurveyDisabled } from 'src/services/analytics/config.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { isAutoMemoryEnabled } from '../../memdir/paths.js'
import { isPolicyAllowed } from '../../services/policyLimits/index.js'
import { useAppState } from '../../state/appStoreContext.js'
import { FILE_READ_TOOL_NAME } from '../../tools/FileReadTool/prompt.js'
import type { Message } from '../../types/message.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { isAutoManagedMemoryFile } from '../../utils/memoryFileDetection.js'
import {
  extractTextContent,
  getLastAssistantMessage,
} from '../../utils/messages.js'
// Side-effect import; no visible usage.
import '../../utils/privacyLevel.js'
import { logOTelEvent } from '../../utils/telemetry/events.js'
import { submitTranscriptShare } from './submitTranscriptShare.js'
import type { TranscriptShareResponse } from './TranscriptSharePrompt.js'
import { useSurveyState } from './useSurveyState.js'
// Side-effect import; no visible usage.
import './useTranscriptAskOverride.js'
import type { FeedbackSurveyResponse } from './utils.js'

const HIDE_THANKS_AFTER_MS = 5000
const AUTO_DISMISS_AFTER_MS = 60_000
const MEMORY_SURVEY_GATE = 'tengu_dunwich_bell'
const MEMORY_SURVEY_EVENT = 'tengu_memory_survey_event'
const MEMORY_SURVEY_PROBABILITY_GATE = 'tengu_velvet_moth'
const TRANSCRIPT_SHARE_TRIGGER = 'memory_survey'

/** A judge's evaluation of whether memory helped the last assistant turn. */
export type MemoryEvaluation = {
  classification: string
  evidence_type?: string
  memory_impact_summary?: string
}

function getMemorySurveyProbability(): number {
  return getFeatureValue_CACHED_MAY_BE_STALE(
    MEMORY_SURVEY_PROBABILITY_GATE,
    0.2,
  )
}

// Constant false: when true, surveys skip the random sampling.
function isMemorySurveySamplingBypassed(): boolean {
  return false
}

function isJudgeClassification(
  classification: string,
): classification is 'helped' | 'harmed' | 'neutral' {
  return (
    classification === 'helped' ||
    classification === 'harmed' ||
    classification === 'neutral'
  )
}

function isMemorySurveyEligible(): boolean {
  return (
    // 3P default: survey off (no GrowthBook on Bedrock/Vertex/Foundry).
    getFeatureValue_CACHED_MAY_BE_STALE(MEMORY_SURVEY_GATE, false) &&
    isAutoMemoryEnabled() &&
    !isFeedbackSurveyDisabled() &&
    isPolicyAllowed('allow_product_feedback') &&
    !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY)
  )
}

// Constant false: when true, the survey is driven by
// AppState.lastMemoryEvaluation instead of the keyword path.
function isJudgeMemorySurveyEnabled(): boolean {
  return false
}

const MEMORY_WORD_RE = /\bmemor(?:y|ies)\b/i

function hasMemoryFileRead(messages: Message[]): boolean {
  for (const message of messages) {
    if (message.type !== 'assistant') {
      continue
    }
    const content = message.message.content
    if (!Array.isArray(content)) {
      continue
    }
    for (const block of content) {
      if (block.type !== 'tool_use' || block.name !== FILE_READ_TOOL_NAME) {
        continue
      }
      const input = block.input as { file_path?: unknown }
      if (
        typeof input.file_path === 'string' &&
        isAutoManagedMemoryFile(input.file_path)
      ) {
        return true
      }
    }
  }
  return false
}

export function useMemorySurvey(
  messages: Message[],
  isLoading: boolean,
  hasActivePrompt = false,
  {
    enabled = true,
    otherSurveyActive = false,
  }: { enabled?: boolean; otherSurveyActive?: boolean } = {},
): {
  state:
    | 'closed'
    | 'open'
    | 'pending'
    | 'thanks'
    | 'transcript_prompt'
    | 'submitting'
    | 'submitted'
  lastResponse: FeedbackSurveyResponse | null
  appearanceId: string
  evaluation: MemoryEvaluation | null
  handleSelect: (selected: FeedbackSurveyResponse) => void
  handleUndo: () => void
  handleTranscriptSelect: (selected: TranscriptShareResponse) => void
} {
  // Track assistant message UUIDs that were already evaluated so we don't
  // re-roll probability on re-renders or re-scan messages for the same turn.
  const seenAssistantUuids = useRef<Set<string>>(new Set())
  // Once a memory file read is observed it stays true for the session —
  // skip the O(n) scan on subsequent turns.
  const memoryReadSeen = useRef(false)
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  // Nothing writes this field.
  const lastMemoryEvaluation = useAppState(s => s.lastMemoryEvaluation)
  const [evaluation, setEvaluation] = useState<MemoryEvaluation | null>(null)
  // Evaluation behind the open survey, attached to its events
  const evaluationRef = useRef<MemoryEvaluation | null>(null)

  const logSurveyEvent = useCallback(
    (
      eventType: 'appeared' | 'responded' | 'timeout',
      appearanceId: string,
      response?: FeedbackSurveyResponse,
    ) => {
      const shownEvaluation = evaluationRef.current
      logEvent(MEMORY_SURVEY_EVENT, {
        event_type:
          eventType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        appearance_id:
          appearanceId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        response:
          response as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        judge_classification:
          shownEvaluation?.classification as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        judge_evidence_type:
          shownEvaluation?.evidence_type as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      void logOTelEvent('feedback_survey', {
        event_type: eventType,
        appearance_id: appearanceId,
        response,
        survey_type: 'memory',
      })
    },
    [],
  )

  const onOpen = useCallback(
    (appearanceId: string) => logSurveyEvent('appeared', appearanceId),
    [logSurveyEvent],
  )

  const onAutoDismiss = useCallback(
    (appearanceId: string) => logSurveyEvent('timeout', appearanceId),
    [logSurveyEvent],
  )

  const onSelect = useCallback(
    (appearanceId: string, selected: FeedbackSurveyResponse) =>
      logSurveyEvent('responded', appearanceId, selected),
    [logSurveyEvent],
  )

  const shouldShowTranscriptPrompt = useCallback(
    (selected: FeedbackSurveyResponse) => {
      if ("external" !== 'ant') {
        return false
      }
      if (selected !== 'bad' && selected !== 'good') {
        return false
      }
      if (getGlobalConfig().transcriptShareDismissed) {
        return false
      }
      if (!isPolicyAllowed('allow_product_feedback')) {
        return false
      }
      return true
    },
    [],
  )

  const onTranscriptPromptShown = useCallback((appearanceId: string) => {
    logEvent(MEMORY_SURVEY_EVENT, {
      event_type:
        'transcript_prompt_appeared' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      appearance_id:
        appearanceId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      trigger:
        TRANSCRIPT_SHARE_TRIGGER as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    void logOTelEvent('feedback_survey', {
      event_type: 'transcript_prompt_appeared',
      appearance_id: appearanceId,
      survey_type: 'memory',
    })
  }, [])

  const onTranscriptSelect = useCallback(
    async (
      appearanceId: string,
      selected: TranscriptShareResponse,
    ): Promise<boolean> => {
      logEvent(MEMORY_SURVEY_EVENT, {
        event_type:
          `transcript_share_${selected}` as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        appearance_id:
          appearanceId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        trigger:
          TRANSCRIPT_SHARE_TRIGGER as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })

      if (selected === 'dont_ask_again') {
        saveGlobalConfig(current => ({
          ...current,
          transcriptShareDismissed: true,
        }))
      }

      if (selected === 'yes') {
        const result = await submitTranscriptShare(
          messagesRef.current,
          TRANSCRIPT_SHARE_TRIGGER,
          appearanceId,
        )
        logEvent(MEMORY_SURVEY_EVENT, {
          event_type: (result.success
            ? 'transcript_share_submitted'
            : 'transcript_share_failed') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          appearance_id:
            appearanceId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          trigger:
            TRANSCRIPT_SHARE_TRIGGER as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          error_code:
            result.errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        return result.success
      }

      return false
    },
    [],
  )

  const {
    state,
    lastResponse,
    appearanceId,
    open,
    handleSelect,
    handleUndo,
    handleTranscriptSelect,
  } = useSurveyState({
    otherSurveyActive,
    hideThanksAfterMs: HIDE_THANKS_AFTER_MS,
    autoDismissAfterMs: AUTO_DISMISS_AFTER_MS,
    onOpen,
    onSelect,
    onAutoDismiss,
    shouldShowTranscriptPrompt,
    onTranscriptPromptShown,
    onTranscriptSelect,
  })

  const lastAssistant = useMemo(
    () => getLastAssistantMessage(messages),
    [messages],
  )

  // Keyword path: the last assistant turn mentions memory and a memory file
  // was read this session.
  useEffect(() => {
    // /clear resets messages but REPL stays mounted — reset refs so a memory
    // read from the previous conversation doesn't leak into the new one.
    if (messages.length === 0) {
      memoryReadSeen.current = false
      seenAssistantUuids.current.clear()
      return
    }

    if (state !== 'closed' || isLoading || hasActivePrompt) {
      return
    }

    if (otherSurveyActive) {
      return
    }

    if (!enabled || isJudgeMemorySurveyEnabled() || !isMemorySurveyEligible()) {
      return
    }

    if (!lastAssistant || seenAssistantUuids.current.has(lastAssistant.uuid)) {
      return
    }

    const text = extractTextContent(lastAssistant.message.content, ' ')
    if (!MEMORY_WORD_RE.test(text)) {
      return
    }

    // Mark as evaluated before the memory-read scan so a turn that mentions
    // "memory" but has no memory read doesn't trigger repeated O(n) scans
    // on subsequent renders with the same last assistant message.
    seenAssistantUuids.current.add(lastAssistant.uuid)

    if (!memoryReadSeen.current) {
      memoryReadSeen.current = hasMemoryFileRead(messages)
    }
    if (!memoryReadSeen.current) {
      return
    }

    if (
      isMemorySurveySamplingBypassed() ||
      Math.random() < getMemorySurveyProbability()
    ) {
      open()
    }
  }, [
    enabled,
    otherSurveyActive,
    state,
    isLoading,
    hasActivePrompt,
    lastAssistant,
    messages,
    open,
  ])

  // Evaluation path: AppState.lastMemoryEvaluation for the last assistant
  // turn. "harmed" always opens the survey; other classifications are sampled.
  useEffect(() => {
    if (messages.length === 0) {
      evaluationRef.current = null
      setEvaluation(null)
      return
    }

    if (state !== 'closed' || isLoading || hasActivePrompt) {
      return
    }

    if (otherSurveyActive) {
      return
    }

    if (!enabled || !isJudgeMemorySurveyEnabled() || !isMemorySurveyEligible()) {
      return
    }

    if (!lastAssistant || !lastMemoryEvaluation) return
    if (lastMemoryEvaluation.assistantUuid !== lastAssistant.uuid) return
    if (seenAssistantUuids.current.has(lastAssistant.uuid)) return
    seenAssistantUuids.current.add(lastAssistant.uuid)

    const judged = lastMemoryEvaluation.evaluation
    if (!isJudgeClassification(judged.classification)) return

    if (!memoryReadSeen.current) {
      memoryReadSeen.current = hasMemoryFileRead(messagesRef.current)
    }
    if (!memoryReadSeen.current) return

    if (
      judged.classification !== 'harmed' &&
      !isMemorySurveySamplingBypassed() &&
      Math.random() >= getMemorySurveyProbability()
    ) {
      return
    }

    evaluationRef.current = judged
    setEvaluation(judged)
    open()
  }, [
    enabled,
    otherSurveyActive,
    state,
    isLoading,
    hasActivePrompt,
    lastAssistant,
    lastMemoryEvaluation,
    messages.length,
    open,
  ])

  return {
    state,
    lastResponse,
    appearanceId,
    evaluation,
    handleSelect,
    handleUndo,
    handleTranscriptSelect,
  }
}
