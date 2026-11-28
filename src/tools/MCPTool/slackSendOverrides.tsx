import * as React from 'react'
import { supportsHyperlinks } from '../../ink/supports-hyperlinks.js'
import { Ansi, Box } from '../../ink.js'
import { createHyperlink } from '../../utils/hyperlink.js'
import { jsonStringify } from '../../utils/slowOperations.js'

// Slack channel ids (public C…, DM D…, private/group G…)
const SLACK_CHANNEL_ID_PATTERN = /^[CDG][A-Z0-9]{6,}$/
const SLACK_SEND_TOOL_NAMES = new Set([
  'slack_send_message',
  'slack_post_message',
])

export function isSlackSendTool(toolName: string): boolean {
  return SLACK_SEND_TOOL_NAMES.has(toolName)
}

function getSlackChannelLink(
  input: Record<string, unknown>,
): { label: string; url: string | null } | null {
  const channel = input.channel_id ?? input.channel
  if (typeof channel !== 'string' || !channel) return null
  const name = channel.replace(/^#/, '')
  const label = `#${name}`
  const url = SLACK_CHANNEL_ID_PATTERN.test(name)
    ? `https://slack.com/app_redirect?channel=${name}`
    : null
  return { label, url }
}

/**
 * Rendering overrides for Slack send-message MCP tools: shown as "Slacked"
 * with the target channel as the tag (a link when the channel is an id and
 * the terminal supports hyperlinks); the raw input only in verbose mode.
 */
export function getSlackSendToolOverrides(): {
  userFacingName: () => string
  renderToolUseMessage: (
    input: Record<string, unknown>,
    options: { verbose: boolean },
  ) => React.ReactNode
  renderToolUseTag: (input: Record<string, unknown>) => React.ReactNode
} {
  return {
    userFacingName() {
      return 'Slacked'
    },
    renderToolUseMessage(input, { verbose }) {
      if (!verbose) return ''
      return Object.entries(input)
        .map(([key, value]) => `${key}: ${jsonStringify(value)}`)
        .join(', ')
    },
    renderToolUseTag(input) {
      const link = getSlackChannelLink(input)
      if (link === null) return null
      return (
        <Box flexWrap="nowrap" marginLeft={1}>
          <Ansi>
            {link.url && supportsHyperlinks()
              ? createHyperlink(link.url, link.label)
              : link.label}
          </Ansi>
        </Box>
      )
    },
  }
}
