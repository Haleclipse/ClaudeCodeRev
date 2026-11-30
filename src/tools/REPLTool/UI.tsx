import * as React from 'react'
import { MessageResponse } from '../../components/MessageResponse.js'
import { Text } from '../../ink.js'
import type { ToolProgressData } from '../../Tool.js'
import type { ProgressMessage } from '../../types/message.js'
import type { ReplProgressData } from './types.js'

export function renderToolUseMessage(
  _input: unknown,
  _options: { verbose: boolean },
): React.ReactNode {
  return ''
}

export function renderToolUseProgressMessage(
  progressMessages: ProgressMessage<ToolProgressData>[],
  _options: { verbose: boolean },
): React.ReactNode {
  const latest = progressMessages.at(-1)?.data as unknown as
    | ReplProgressData
    | undefined
  return (
    <MessageResponse>
      <Text dimColor>{latest ? `Running ${latest.toolName}…` : 'Working…'}</Text>
    </MessageResponse>
  )
}

export function renderToolUseRejectedMessage(): React.ReactNode {
  return (
    <MessageResponse>
      <Text color="warning">Rejected</Text>
    </MessageResponse>
  )
}

export function renderToolUseErrorMessage(
  result: unknown,
  _options: { verbose: boolean },
): React.ReactNode {
  return (
    <MessageResponse>
      <Text color="error">{typeof result === 'string' ? result : 'Error'}</Text>
    </MessageResponse>
  )
}
