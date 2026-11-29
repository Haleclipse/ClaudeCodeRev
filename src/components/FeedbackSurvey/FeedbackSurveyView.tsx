import React from 'react'
import { Box, Button, Text } from '../../ink.js'
import { useDebouncedDigitInput } from './useDebouncedDigitInput.js'
import type { FeedbackSurveyResponse } from './utils.js'

type Props = {
  onSelect: (option: FeedbackSurveyResponse) => void
  inputValue: string
  setInputValue: (value: string) => void
  message?: React.ReactNode
  /** Bold question text. @default true */
  messageBold?: boolean
  mountDelayMs?: number
}

const RESPONSE_INPUTS = ['0', '1', '2', '3'] as const
type ResponseInput = (typeof RESPONSE_INPUTS)[number]

const inputToResponse: Record<ResponseInput, FeedbackSurveyResponse> = {
  '0': 'dismissed',
  '1': 'bad',
  '2': 'fine',
  '3': 'good',
} as const

const RESPONSE_OPTIONS: { key: ResponseInput; label: string }[] = [
  { key: '1', label: 'Bad' },
  { key: '2', label: 'Fine' },
  { key: '3', label: 'Good' },
  { key: '0', label: 'Dismiss' },
]

const OPTION_WIDTH = 10

export const isValidResponseInput = (input: string): input is ResponseInput =>
  (RESPONSE_INPUTS as readonly string[]).includes(input)

const DEFAULT_MESSAGE = 'How is Claude doing this session? (optional)'

export function FeedbackSurveyView({
  onSelect,
  inputValue,
  setInputValue,
  message = DEFAULT_MESSAGE,
  messageBold = true,
  mountDelayMs,
}: Props): React.ReactNode {
  useDebouncedDigitInput({
    inputValue,
    setInputValue,
    isValidDigit: isValidResponseInput,
    onDigit: digit => onSelect(inputToResponse[digit]),
    mountDelayMs,
  })

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box>
        <Box minWidth={2}>
          <Text color="ansi:cyan">●</Text>
        </Box>
        <Text bold={messageBold} wrap="wrap">
          {message}
        </Text>
      </Box>

      <Box marginLeft={2}>
        {RESPONSE_OPTIONS.map(({ key, label }) => (
          <Box key={key} width={OPTION_WIDTH}>
            <Button
              tabIndex={-1}
              onAction={() => {
                setInputValue('')
                onSelect(inputToResponse[key])
              }}
            >
              {({ hovered }) => (
                <Text
                  backgroundColor={
                    hovered ? 'userMessageBackgroundHover' : undefined
                  }
                >
                  <Text color="ansi:cyan">{key}</Text>: {label}
                </Text>
              )}
            </Button>
          </Box>
        ))}
      </Box>
    </Box>
  )
}
