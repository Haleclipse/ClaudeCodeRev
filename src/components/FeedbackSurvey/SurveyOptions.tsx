import * as React from 'react'
import { Box, Button, Text } from '../../ink.js'

type Props<K extends string> = {
  options: readonly { key: K; label: string }[]
  optionWidth: number
  onSelect: (key: K) => void
  marginTop?: number
}

/** The row of clickable "<key>: <label>" answers under a survey. */
export function SurveyOptions<K extends string>({
  options,
  optionWidth,
  onSelect,
  marginTop,
}: Props<K>): React.ReactNode {
  return (
    <Box marginLeft={2} marginTop={marginTop}>
      {options.map(({ key, label }) => (
        <Box key={key} width={optionWidth}>
          <Button tabIndex={-1} onAction={() => onSelect(key)}>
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
  )
}
