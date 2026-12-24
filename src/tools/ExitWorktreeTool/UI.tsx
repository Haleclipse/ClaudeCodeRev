import * as React from 'react'
import { MessageResponse } from '../../components/MessageResponse.js'
import { Box, Text } from '../../ink.js'
import type { ToolProgressData } from '../../Tool.js'
import type { ProgressMessage } from '../../types/message.js'
import type { ThemeName } from '../../utils/theme.js'
import type { Output } from './ExitWorktreeTool.js'

// The action is part of the tool name (userFacingName); the argument text is
// empty
export function renderToolUseMessage(
  _input: Partial<{ action: 'keep' | 'remove' }>,
): React.ReactNode {
  return ''
}

export function renderToolResultMessage(
  output: Output,
  _progressMessagesForMessage: ProgressMessage<ToolProgressData>[],
  _options: { theme: ThemeName },
): React.ReactNode {
  const actionLabel =
    output.action === 'keep' ? 'Kept worktree' : 'Removed worktree'
  return (
    <MessageResponse>
      <Box flexDirection="column">
        <Text>
          {actionLabel}
          {output.worktreeBranch ? (
            <>
              {' '}
              (branch <Text bold>{output.worktreeBranch}</Text>)
            </>
          ) : null}
        </Text>
        <Text dimColor>Returned to {output.originalCwd}</Text>
      </Box>
    </MessageResponse>
  )
}
