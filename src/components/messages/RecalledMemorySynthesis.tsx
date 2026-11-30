import React, { useContext, useMemo, useState } from 'react'
import { TEARDROP_ASTERISK } from '../../constants/figures.js'
import { NoSelect } from '../../ink/components/NoSelect.js'
import { Box, Text } from '../../ink.js'
import type { Message } from '../../types/message.js'
import type { Attachment } from '../../utils/attachments.js'
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js'
import { useDebouncedDigitInput } from '../FeedbackSurvey/useDebouncedDigitInput.js'
import { useInputValue } from '../PromptInput/promptInputValueStore.js'
import {
  type MessageSentiment,
  RateMessageContext,
  useMessageRating,
} from '../messageRating.js'

type RelevantMemory = Extract<
  Attachment,
  { type: 'relevant_memories' }
>['memories'][number]

/** Cited source counts sent with tiny-memory ratings. */
type ScopeCounts = {
  cited_team_count: number
  cited_private_count: number
}

const SOURCES_SEPARATOR = '\n\nSources: '

// Synthesis text, optionally followed by "\n\nSources: a, b, c".
function splitSynthesis(content: string): {
  synthesis: string
  sources: string[]
} {
  const idx = content.lastIndexOf(SOURCES_SEPARATOR)
  if (idx === -1) return { synthesis: content, sources: [] }
  return {
    synthesis: content.slice(0, idx),
    sources: content
      .slice(idx + SOURCES_SEPARATOR.length)
      .split(', ')
      .filter(Boolean),
  }
}

function isTeamSource(source: string): boolean {
  return source.startsWith('team/') || source.startsWith('team\\')
}

const SYNTHESIS_PATH_RE = /^<synthesis:(.+)>$/

/** Non-empty and every memory is a synthesized one (<synthesis:…> path). */
export function isSynthesisMemories(memories: RelevantMemory[]): boolean {
  return (
    memories.length > 0 && memories.every(m => SYNTHESIS_PATH_RE.test(m.path))
  )
}

function countCitedSources(memories: RelevantMemory[]): ScopeCounts {
  let team = 0
  let personal = 0
  for (const memory of memories) {
    for (const source of splitSynthesis(memory.content).sources) {
      if (isTeamSource(source)) team++
      else personal++
    }
  }
  return { cited_team_count: team, cited_private_count: personal }
}

type Props = {
  memories: RelevantMemory[]
  messageUuid: string | undefined
  addMargin: boolean
  bg: React.ComponentProps<typeof Box>['backgroundColor']
  isTranscriptMode?: boolean
}

/**
 * Tiny memory recall: "Recalled from memory" plus the synthesized facts as
 * bullet lines. In fullscreen (outside transcript mode) the first entry gets
 * [Good] / [Bad] rating buttons.
 */
export function RecalledMemorySynthesis({
  memories,
  messageUuid,
  addMargin,
  bg,
  isTranscriptMode,
}: Props): React.ReactNode {
  const rateMessage = useContext(RateMessageContext)
  const rating = useMessageRating(messageUuid)
  const [hover, setHover] = useState<MessageSentiment | null>(null)
  const ratingEnabled =
    isFullscreenEnvEnabled() &&
    !isTranscriptMode &&
    rateMessage !== null &&
    messageUuid !== undefined
  const scopeCounts = useMemo(() => countCitedSources(memories), [memories])

  return (
    <Box
      flexDirection="column"
      marginTop={addMargin ? 1 : 0}
      backgroundColor={bg}
    >
      {memories.map((memory, i) => {
        const { synthesis } = splitSynthesis(memory.content)
        const lines = synthesis
          .split('\n')
          .map(line => line.replace(/^-\s*/, ''))
          .filter(Boolean)
        return (
          <Box key={memory.path} flexDirection="column">
            <Box flexDirection="row">
              <Box minWidth={2}>
                <Text color="remember">{TEARDROP_ASTERISK}</Text>
              </Box>
              {/* Gated; constant false in this build */}
              {false}
              <Text bold color="remember">
                Recalled from memory
              </Text>
              {ratingEnabled && i === 0 && (
                <>
                  <Text dimColor> · </Text>
                  <RatingButton
                    label="[Good]"
                    color="success"
                    sentiment="positive"
                    hover={hover}
                    rating={rating}
                    setHover={setHover}
                    onRate={sentiment =>
                      rateMessage(
                        messageUuid!,
                        sentiment,
                        'tiny_memory',
                        scopeCounts,
                      )
                    }
                  />
                  <Text> </Text>
                  <RatingButton
                    label="[Bad]"
                    color="error"
                    sentiment="negative"
                    hover={hover}
                    rating={rating}
                    setHover={setHover}
                    onRate={sentiment =>
                      rateMessage(
                        messageUuid!,
                        sentiment,
                        'tiny_memory',
                        scopeCounts,
                      )
                    }
                  />
                </>
              )}
            </Box>
            {lines.map((line, j) => (
              <Box key={j} flexDirection="row" marginTop={j > 0 ? 1 : 0}>
                <Box width={4} flexShrink={0}>
                  <Text dimColor>{'  · '}</Text>
                </Box>
                <Box flexShrink={1} flexGrow={1}>
                  <Text wrap="wrap">{line}</Text>
                </Box>
              </Box>
            ))}
          </Box>
        )
      })}
    </Box>
  )
}

// Clickable rating label; hovering drops its color, and it dims when the
// message is already rated the other way.
function RatingButton({
  label,
  color,
  sentiment,
  hover,
  rating,
  setHover,
  onRate,
}: {
  label: string
  color: 'success' | 'error'
  sentiment: MessageSentiment
  hover: MessageSentiment | null
  rating: MessageSentiment | undefined
  setHover: (sentiment: MessageSentiment | null) => void
  onRate: (sentiment: MessageSentiment) => void
}): React.ReactNode {
  return (
    <NoSelect
      onClick={() => onRate(sentiment)}
      onMouseEnter={() => setHover(sentiment)}
      onMouseLeave={() => setHover(null)}
    >
      <Text
        color={hover === sentiment ? undefined : color}
        dimColor={rating !== undefined && rating !== sentiment}
      >
        {label}
      </Text>
    </NoSelect>
  )
}

function isRatingKey(char: string): char is '+' | '-' {
  return char === '+' || char === '-'
}

/**
 * Keyboard rating for the latest tiny-memory recall: typing "+" or "-" alone
 * in the prompt rates it (via useDebouncedDigitInput).
 */
export function TinyMemoryRatingListener({
  messages,
  setInputValue,
  enabled,
}: {
  messages: Message[]
  setInputValue: (value: string) => void
  enabled: boolean
}): React.ReactNode {
  const inputValue = useInputValue()
  const rateMessage = useContext(RateMessageContext)
  const target = useMemo(() => {
    if (!enabled) return null
    const last = messages.findLast(
      m =>
        m.type === 'attachment' &&
        m.attachment.type === 'relevant_memories' &&
        isSynthesisMemories(m.attachment.memories as RelevantMemory[]),
    )
    if (last?.type !== 'attachment') return null
    if (last.attachment.type !== 'relevant_memories') return null
    return {
      uuid: last.uuid,
      scopeCounts: countCitedSources(
        last.attachment.memories as RelevantMemory[],
      ),
    }
  }, [enabled, messages])

  useDebouncedDigitInput({
    inputValue,
    setInputValue,
    isValidDigit: isRatingKey,
    onDigit: key => {
      if (rateMessage === null || target === null) return
      rateMessage(
        target.uuid,
        key === '+' ? 'positive' : 'negative',
        'tiny_memory',
        target.scopeCounts,
      )
    },
    enabled: enabled && rateMessage !== null && target !== null,
  })
  return null
}
