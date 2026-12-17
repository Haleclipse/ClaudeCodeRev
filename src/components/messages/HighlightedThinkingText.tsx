import figures from 'figures'
import * as React from 'react'
import { useContext } from 'react'
import { useQueuedMessage } from '../../context/QueuedMessageContext.js'
import { Box, Text } from '../../ink.js'
import { formatBriefTimestamp } from '../../utils/formatBriefTimestamp.js'
import {
  findThinkingTriggerPositions,
  getRainbowColor,
  isUltrathinkEnabled,
} from '../../utils/thinking.js'
import { Divider } from '../design-system/Divider.js'
import { MessageActionsSelectedContext } from '../messageActions.js'

type Props = {
  text: string | { head: string; hiddenLines: number; tail: string }
  useBriefLayout?: boolean
  timestamp?: string
}

export function HighlightedThinkingText({
  text,
  useBriefLayout,
  timestamp,
}: Props): React.ReactNode {
  // Brief/assistant mode: chat-style "You" label instead of the ❯ highlight.
  // Parent drops its backgroundColor when this is true, so no grey shows
  // through. No manual wrap needed — Ink wraps inside the parent Box.
  const queuedMessage = useQueuedMessage()
  const isQueued = queuedMessage?.isQueued ?? false
  const isSelected = useContext(MessageActionsSelectedContext)
  const pointerColor = isSelected ? 'suggestion' : 'subtle'
  const truncated = typeof text === 'object'
  if (useBriefLayout) {
    const ts = timestamp ? formatBriefTimestamp(timestamp) : ''
    const textColor = isQueued ? 'subtle' : 'text'
    return (
      <Box flexDirection="column" paddingLeft={2}>
        <Box flexDirection="row">
          <Text color={isQueued ? 'subtle' : 'briefLabelYou'}>You</Text>
          {ts ? <Text dimColor> {ts}</Text> : null}
        </Box>
        {truncated ? (
          <>
            <Text color={textColor}>{text.head}</Text>
            <HiddenLinesRule hiddenLines={text.hiddenLines} indent={2} />
            <Text color={textColor}>{text.tail}</Text>
          </>
        ) : (
          <Text color={textColor}>{text}</Text>
        )}
      </Box>
    )
  }

  const indent = 3 + (queuedMessage?.paddingWidth ?? 0)
  return (
    <Box flexDirection="row">
      <Box flexShrink={0}>
        <Text color={pointerColor}>{figures.pointer} </Text>
      </Box>
      {truncated ? (
        <Box flexDirection="column">
          <HighlightedPromptText text={text.head} />
          <HiddenLinesRule hiddenLines={text.hiddenLines} indent={indent} />
          <HighlightedPromptText text={text.tail} />
        </Box>
      ) : (
        <HighlightedPromptText text={text} />
      )}
    </Box>
  )
}

function HiddenLinesRule({
  hiddenLines,
  indent,
}: {
  hiddenLines: number
  indent: number
}): React.ReactNode {
  const title = `(${hiddenLines} ${hiddenLines === 1 ? 'line' : 'lines'} hidden)`
  return (
    <Divider
      title={title}
      titleAlign="start"
      color="subtle"
      padding={indent}
    />
  )
}

function HighlightedPromptText({ text }: { text: string }): React.ReactNode {
  const triggers = isUltrathinkEnabled()
    ? findThinkingTriggerPositions(text)
    : []

  if (triggers.length === 0) {
    return <Text color="text">{text}</Text>
  }

  // Static rainbow (no shimmer — transcript messages don't animate)
  const parts: React.ReactNode[] = []
  let cursor = 0
  for (const t of triggers) {
    if (t.start > cursor) {
      parts.push(
        <Text key={`plain-${cursor}`} color="text">
          {text.slice(cursor, t.start)}
        </Text>,
      )
    }
    for (let i = t.start; i < t.end; i++) {
      parts.push(
        <Text key={`rb-${i}`} color={getRainbowColor(i - t.start)}>
          {text[i]}
        </Text>,
      )
    }
    cursor = t.end
  }
  if (cursor < text.length) {
    parts.push(
      <Text key={`plain-${cursor}`} color="text">
        {text.slice(cursor)}
      </Text>,
    )
  }

  return <Text>{parts}</Text>
}
