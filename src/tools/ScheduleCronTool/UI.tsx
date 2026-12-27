import React from 'react'
import { EmptyState } from '../../components/design-system/EmptyState.js'
import { MessageResponse } from '../../components/MessageResponse.js'
import { Box, Text } from '../../ink.js'
import { truncate } from '../../utils/format.js'
import type { CreateOutput } from './CronCreateTool.js'
import type { DeleteOutput } from './CronDeleteTool.js'
import type { ListOutput } from './CronListTool.js'

// --- CronCreate -------------------------------------------------------------

export function renderCreateToolUseMessage(
  input: Partial<{ cron: string; prompt: string }>,
): React.ReactNode {
  return `${input.cron ?? ''}${input.prompt ? `: ${truncate(input.prompt, 60, true)}` : ''}`
}

export function renderCreateResultMessage(
  output: CreateOutput,
): React.ReactNode {
  return (
    <MessageResponse>
      <Text>
        Scheduled <Text bold>{output.id}</Text>{' '}
        <Text dimColor>({output.humanSchedule})</Text>
      </Text>
    </MessageResponse>
  )
}

// --- CronDelete -------------------------------------------------------------

export function renderDeleteToolUseMessage(
  input: Partial<{ id: string }>,
): React.ReactNode {
  return input.id ?? ''
}

export function renderDeleteResultMessage(
  output: DeleteOutput,
): React.ReactNode {
  return (
    <MessageResponse>
      <Text>
        Cancelled <Text bold>{output.id}</Text>
      </Text>
    </MessageResponse>
  )
}

// --- CronList ---------------------------------------------------------------

export function renderListToolUseMessage(): React.ReactNode {
  return ''
}

export function renderListResultMessage(output: ListOutput): React.ReactNode {
  if (output.jobs.length === 0) {
    return (
      <MessageResponse>
        <EmptyState>No scheduled jobs</EmptyState>
      </MessageResponse>
    )
  }
  return (
    <MessageResponse>
      <Box flexDirection="column">
        {output.jobs.map(j => (
          <Text key={j.id}>
            <Text bold>{j.id}</Text>{' '}
            <Text dimColor>
              {j.humanSchedule}
              {j.recurring ? ' (recurring)' : ' (one-shot)'}
              {j.durable === false ? ' [session-only]' : ''}
              {j.prompt ? `: ${truncate(j.prompt, 60, true)}` : ''}
            </Text>
          </Text>
        ))}
      </Box>
    </MessageResponse>
  )
}

// --- Shared -----------------------------------------------------------------
