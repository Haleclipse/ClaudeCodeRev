import { basename } from 'path'
import * as React from 'react'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { Box, Text } from '../../ink.js'
import {
  clipHunksToRows,
  clipMemoryBody,
  type MemoryWriteRecord,
} from '../../memdir/memoryReviewSurvey.js'
import { Divider } from '../design-system/Divider.js'
import { MoreLines } from '../design-system/MoreLines.js'
import { StructuredDiffList } from '../StructuredDiffList.js'
import { memoryWritePreviewWidth } from './memoryWritePreviewWidth.js'
import { SurveyOptions } from './SurveyOptions.js'
import { useDebouncedDigitInput } from './useDebouncedDigitInput.js'
import type { MemoryWriteOutcome } from './useMemoryWriteSurvey.js'

type OutcomeInput = '1' | '2'

const INPUT_TO_OUTCOME: Record<OutcomeInput, MemoryWriteOutcome> = {
  '1': 'approve',
  '2': 'reject',
}

const OUTCOME_OPTIONS: { key: OutcomeInput; label: string }[] = [
  { key: '1', label: 'Keep' },
  { key: '2', label: 'Undo' },
]

const OPTION_WIDTH = 10

// Fills the rule around the preview
const DIVIDER_CHAR = '╌'

function isValidOutcomeInput(input: string): input is OutcomeInput {
  return input === '1' || input === '2'
}

type Props = {
  record: MemoryWriteRecord
  summary: string | null
  summaryLineThreshold: number
  countdownSec: number | null
  onOutcome: (outcome: MemoryWriteOutcome) => void
  inputValue: string
  setInputValue: (value: string) => void
}

/** A memory write with "1: Keep / 2: Undo" answers. */
export function MemoryWriteSurveyView({
  record,
  summary,
  summaryLineThreshold,
  countdownSec,
  onOutcome,
  inputValue,
  setInputValue,
}: Props): React.ReactNode {
  'use no memo'
  const { columns } = useTerminalSize()
  useDebouncedDigitInput({
    inputValue,
    setInputValue,
    isValidDigit: isValidOutcomeInput,
    onDigit: digit => onOutcome(INPUT_TO_OUTCOME[digit]),
  })
  const width = memoryWritePreviewWidth(columns)
  const fileName = basename(record.filePath)
  const dividerLength = Math.max(0, columns - 2 - stringWidth(fileName) - 1)

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box>
        <Box minWidth={2}>
          <Text color="ansi:cyan">●</Text>
        </Box>
        <Text bold>Memory {record.isEdit ? 'updated' : 'written'}</Text>
        {countdownSec !== null && (
          <Text dimColor> · auto-hides in {countdownSec}s</Text>
        )}
      </Box>
      <Box flexDirection="column">
        <Box>
          <Box minWidth={2}>
            <Text dimColor>{DIVIDER_CHAR}</Text>
          </Box>
          <Text dimColor>
            {fileName} {DIVIDER_CHAR.repeat(dividerLength)}
          </Text>
        </Box>
        <Box paddingX={1} flexDirection="column">
          <RecordPreview
            record={record}
            summary={summary}
            maxLines={summaryLineThreshold}
            width={width}
          />
        </Box>
        <Divider char={DIVIDER_CHAR} />
      </Box>
      <SurveyOptions
        options={OUTCOME_OPTIONS}
        optionWidth={OPTION_WIDTH}
        onSelect={key => {
          setInputValue('')
          onOutcome(INPUT_TO_OUTCOME[key])
        }}
      />
    </Box>
  )
}

// A summary, when there is one, replaces the preview; otherwise the diff or
// body is cut to `maxLines` display rows.
function RecordPreview({
  record,
  summary,
  maxLines,
  width,
}: {
  record: MemoryWriteRecord
  summary: string | null
  maxLines: number
  width: number
}): React.ReactNode {
  const body = record.isEdit
    ? null
    : clipMemoryBody(record.body, width, maxLines)
  const diff = record.isEdit
    ? clipHunksToRows(record.structuredPatch, width, maxLines)
    : null
  if (summary) {
    return <Text wrap="wrap">{summary}</Text>
  }
  if (record.isEdit && record.structuredPatch.length > 0 && diff) {
    return (
      <>
        <StructuredDiffList
          hunks={diff.hunks}
          dim={false}
          width={width}
          filePath={record.filePath}
          firstLine={null}
        />
        {diff.hiddenRows > 0 && <MoreLines count={diff.hiddenRows} />}
      </>
    )
  }
  if (!body) return null
  return (
    <>
      <Text wrap="wrap">{body.text}</Text>
      {body.hiddenRows > 0 && <MoreLines count={body.hiddenRows} />}
    </>
  )
}
