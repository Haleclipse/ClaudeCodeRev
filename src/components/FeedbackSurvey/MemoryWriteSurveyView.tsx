import type { StructuredPatchHunk } from 'diff'
import { basename } from 'path'
import * as React from 'react'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { Box, Text } from '../../ink.js'
import type { MemoryWriteRecord } from '../../memdir/memoryReviewSurvey.js'
import { Divider } from '../design-system/Divider.js'
import { MoreLines } from '../design-system/MoreLines.js'
import { StructuredDiffList } from '../StructuredDiffList.js'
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
  lineCount: number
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
  lineCount,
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
  const truncated = lineCount > summaryLineThreshold
  const width = Math.max(20, columns - 6)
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
            truncated={truncated}
            maxLines={summaryLineThreshold}
            width={width}
            hiddenCount={Math.max(0, lineCount - summaryLineThreshold)}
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

// Past the line limit a summary replaces the preview, when there is one;
// otherwise the diff or body is cut to the limit.
function RecordPreview({
  record,
  summary,
  truncated,
  maxLines,
  width,
  hiddenCount,
}: {
  record: MemoryWriteRecord
  summary: string | null
  truncated: boolean
  maxLines: number
  width: number
  hiddenCount: number
}): React.ReactNode {
  if (summary && truncated) {
    return <Text wrap="wrap">{summary}</Text>
  }
  if (record.isEdit && record.structuredPatch.length > 0) {
    const hunks = truncated
      ? truncateHunks(record.structuredPatch, maxLines)
      : record.structuredPatch
    return (
      <>
        <StructuredDiffList
          hunks={hunks}
          dim={false}
          width={width}
          filePath={record.filePath}
          firstLine={null}
        />
        {truncated && <MoreLines count={hiddenCount} />}
      </>
    )
  }
  const lines = record.body.split('\n')
  const shownLines = truncated ? lines.slice(0, maxLines) : lines
  return (
    <>
      <Text wrap="wrap">{shownLines.join('\n')}</Text>
      {truncated && <MoreLines count={hiddenCount} />}
    </>
  )
}

/** The leading hunks up to `maxLines` lines, cutting the hunk that crosses it. */
function truncateHunks(
  hunks: StructuredPatchHunk[],
  maxLines: number,
): StructuredPatchHunk[] {
  const kept: StructuredPatchHunk[] = []
  let remaining = maxLines
  for (const hunk of hunks) {
    if (remaining <= 0) break
    if (hunk.lines.length <= remaining) {
      kept.push(hunk)
      remaining -= hunk.lines.length
    } else {
      kept.push({ ...hunk, lines: hunk.lines.slice(0, remaining) })
      remaining = 0
    }
  }
  return kept
}
