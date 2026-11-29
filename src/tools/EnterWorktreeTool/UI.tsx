import * as React from 'react'
import { MessageResponse } from '../../components/MessageResponse.js'
import { Box, Text } from '../../ink.js'
import type { ToolProgressData } from '../../Tool.js'
import type { ProgressMessage } from '../../types/message.js'
import type { ThemeName } from '../../utils/theme.js'
import type { Output } from './EnterWorktreeTool.js'

export function renderToolUseMessage({
  name,
  path,
}: Partial<{ name: string; path: string }>): React.ReactNode {
  return path ?? name ?? ''
}

export function renderToolResultMessage(
  output: Output,
  _progressMessagesForMessage: ProgressMessage<ToolProgressData>[],
  _options: { theme: ThemeName },
): React.ReactNode {
  return (
    <MessageResponse>
      <Box flexDirection="column">
        <Text>
          Switched to worktree
          {output.worktreeBranch ? (
            <Text>
              {' '}
              on branch <Text bold>{output.worktreeBranch}</Text>
            </Text>
          ) : null}
        </Text>
        <Text dimColor>{output.worktreePath}</Text>
      </Box>
    </MessageResponse>
  )
}
