/**
 * The peek panel's view of a blocked job's pending question: the first question
 * and its numbered choices.
 */
import * as React from 'react'
import type { PendingQuestion } from '../hooks/toolPermission/permissionQueueSignal.js'
import { Box, Text } from '../ink.js'
import type { Theme } from '../utils/theme.js'

export function FleetQuestionPreview({
  questions,
  ageLabel,
  ageColor,
}: {
  questions: PendingQuestion[]
  ageLabel: string
  ageColor: keyof Theme | undefined
}): React.ReactNode {
  const first = questions[0]
  if (!first) return null
  return (
    <Box flexDirection="column">
      <Box>
        <Text color={ageColor}>{ageLabel}</Text>
        <Text> </Text>
        <Box flexGrow={1} width={0}>
          <Text bold wrap="truncate">
            {first.question}
          </Text>
        </Box>
        {questions.length > 1 && (
          <Box flexShrink={0} paddingLeft={1}>
            <Text dimColor>+{questions.length - 1} more · enter to open</Text>
          </Box>
        )}
      </Box>
      {first.options.map((option, index) => (
        <Box key={option.label} paddingLeft={2}>
          <Box width={3} flexShrink={0}>
            <Text dimColor>{index + 1}.</Text>
          </Box>
          <Box flexGrow={1} width={0}>
            <Text wrap="truncate">
              {option.label}
              {option.description && (
                <Text dimColor> · {option.description}</Text>
              )}
            </Text>
          </Box>
        </Box>
      ))}
      <Box paddingLeft={5}>
        <Text dimColor>or type your own answer below</Text>
      </Box>
    </Box>
  )
}

/** The label of the first question's choice numbered `key` (1–9), if any. */
export function optionLabelForKey(
  key: string,
  questions: PendingQuestion[] | undefined,
): string | null {
  const first = questions?.[0]
  if (!first || key < '1' || key > '9') return null
  const index = Number(key) - 1
  return first.options[index]?.label ?? null
}
