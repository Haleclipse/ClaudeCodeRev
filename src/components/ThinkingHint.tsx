import React, { useEffect, useRef, useState } from 'react'
import { Box, Text } from '../ink.js'
import { MessageResponse } from './MessageResponse.js'
import { useIsSpinnerThinking } from './Spinner/spinnerStore.js'
import { ToolUseLoader } from './ToolUseLoader.js'

// Hints shown while the model keeps thinking, each after its afterMs of
// continuous thinking.
const THINKING_HINTS = [
  { afterMs: 1_000, text: 'Hmm…' },
  { afterMs: 6_000, text: 'This one needs a moment…' },
  { afterMs: 12_000, text: 'Working through it…' },
  { afterMs: 20_000, text: 'Untangling some thoughts…' },
  { afterMs: 28_000, text: 'Weighing a few approaches…' },
  { afterMs: 36_000, text: 'Consulting the rubber duck…' },
  { afterMs: 48_000, text: 'Cross-referencing seventeen theories…' },
  { afterMs: 60_000, text: 'Double-checking the double-checks…' },
  { afterMs: 80_000, text: 'Almost there…' },
  { afterMs: 108_000, text: 'Pacing in small circles…' },
  { afterMs: 120_000, text: 'Reticulating splines…' },
  { afterMs: 135_000, text: 'Hmm…?' },
  {
    afterMs: 150_000,
    text: 'Staring thoughtfully into the middle distance…',
  },
  { afterMs: 165_000, text: 'Still here, still at it…' },
]

export function ThinkingHint({
  isLoading,
}: {
  isLoading: boolean
}): React.ReactNode {
  'use no memo'
  const isSpinnerThinking = useIsSpinnerThinking()
  // Index into THINKING_HINTS of the hint currently shown; -1 = none.
  const [hintIndex, setHintIndex] = useState(-1)
  const hintIndexRef = useRef(hintIndex)
  hintIndexRef.current = hintIndex
  useEffect(() => {
    if (!isSpinnerThinking || !isLoading) {
      if (hintIndexRef.current !== -1) setHintIndex(-1)
      return
    }
    const timers = THINKING_HINTS.map((hint, index) =>
      setTimeout(setHintIndex, hint.afterMs, index),
    )
    return () => {
      for (const timer of timers) clearTimeout(timer)
    }
  }, [isSpinnerThinking, isLoading])

  if (hintIndex < 0 || !isSpinnerThinking || !isLoading) return null

  return (
    <Box flexDirection="column" marginTop={1} width="100%">
      <Box flexDirection="row">
        <ToolUseLoader shouldAnimate isUnresolved isError={false} />
        <Text>Thinking</Text>
      </Box>
      <MessageResponse>
        <Text dimColor>{THINKING_HINTS[hintIndex]!.text}</Text>
      </MessageResponse>
    </Box>
  )
}
