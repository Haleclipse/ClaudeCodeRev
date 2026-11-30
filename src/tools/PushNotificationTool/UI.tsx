import React from 'react'
import { MessageResponse } from '../../components/MessageResponse.js'
import { SlashCommandLink } from '../../components/SlashCommandLink.js'
import { Box, Text } from '../../ink.js'
import type { Input, Output } from './PushNotificationTool.js'

export function renderToolUseMessage(input: Partial<Input>): React.ReactNode {
  if (!input.message) return ''
  return input.message
}

export function renderToolResultMessage(output: Output): React.ReactNode {
  let content: React.ReactNode
  if (output.disabledReason === 'config_off') {
    content = (
      <Box flexDirection="row">
        <Text>
          Not sent because &quot;Push when Claude decides&quot; is disabled in{' '}
        </Text>
        <SlashCommandLink command="config" />
        <Text>.</Text>
      </Box>
    )
  } else if (output.disabledReason === 'user_present') {
    content = <Text>Not sent because you&apos;re active in this terminal.</Text>
  } else if (output.disabledReason === 'bridge_inactive') {
    content = output.localSent ? (
      <Text>Terminal notification sent.</Text>
    ) : (
      <Box flexDirection="row">
        <Text>Not sent — Remote Control is off. Enable with </Text>
        <SlashCommandLink command="remote-control" />
        <Text>.</Text>
      </Box>
    )
  } else {
    if (output.localSent === undefined) return null
    content = (
      <Text>
        {output.localSent
          ? 'Terminal and mobile notification sent.'
          : 'Mobile notification sent.'}
      </Text>
    )
  }
  return <MessageResponse height={1}>{content}</MessageResponse>
}
