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
  /** Offer "4: Not sure" between "Good" and "Dismiss". @default false */
  showNotSure?: boolean
}

type ResponseInput = '0' | '1' | '2' | '3' | '4'

const inputToResponse: Record<ResponseInput, FeedbackSurveyResponse> = {
  '0': 'dismissed',
  '1': 'bad',
  '2': 'fine',
  '3': 'good',
  '4': 'not_sure',
} as const

type ResponseOption = { key: ResponseInput; label: string }

const RATING_OPTIONS: ResponseOption[] = [
  { key: '1', label: 'Bad' },
  { key: '2', label: 'Fine' },
  { key: '3', label: 'Good' },
]
const NOT_SURE_OPTION: ResponseOption = { key: '4', label: 'Not sure' }
const DISMISS_OPTION: ResponseOption = { key: '0', label: 'Dismiss' }

const OPTION_WIDTH = 10
const NOT_SURE_OPTION_WIDTH = 12

export function isValidResponseInput(
  input: string,
  showNotSure = false,
): input is ResponseInput {
  if (input === '4') return showNotSure
  return input === '0' || input === '1' || input === '2' || input === '3'
}

const DEFAULT_MESSAGE = 'How is Claude doing this session? (optional)'

export function FeedbackSurveyView({
  onSelect,
  inputValue,
  setInputValue,
  message = DEFAULT_MESSAGE,
  messageBold = true,
  mountDelayMs,
  showNotSure = false,
}: Props): React.ReactNode {
  const options = showNotSure
    ? [...RATING_OPTIONS, NOT_SURE_OPTION, DISMISS_OPTION]
    : [...RATING_OPTIONS, DISMISS_OPTION]
  const itemWidth = showNotSure ? NOT_SURE_OPTION_WIDTH : OPTION_WIDTH

  useDebouncedDigitInput({
    inputValue,
    setInputValue,
    isValidDigit: (input: string): input is ResponseInput =>
      isValidResponseInput(input, showNotSure),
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
        {options.map(({ key, label }) => (
          <Box key={key} width={itemWidth}>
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
