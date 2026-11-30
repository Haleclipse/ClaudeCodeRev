import * as React from 'react'
import { z } from 'zod/v4'
import { MessageResponse } from '../../components/MessageResponse.js'
import { Text } from '../../ink.js'
import { buildTool, type Tool } from '../../Tool.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import type { ReplContext, ReplRegisteredTool } from './types.js'

/** Turn the tools registered inside the REPL (registerTool) into Tool objects. */
export function createRegisteredTools(
  registeredTools: ReplContext['registeredTools'],
): Tool[] {
  const tools: Tool[] = []
  for (const [, entry] of registeredTools) {
    tools.push(createRegisteredTool(entry))
  }
  return tools
}

function renderToolResultMessage(result: unknown): React.ReactNode {
  let text: string
  try {
    text = jsonStringify(result, null, 2)
  } catch {
    text = String(result)
  }
  return (
    <MessageResponse>
      <Text>{text}</Text>
    </MessageResponse>
  )
}

function renderToolUseErrorMessage(
  result: unknown,
  { verbose }: { verbose: boolean },
): React.ReactNode {
  return (
    <MessageResponse>
      <Text color="error">{typeof result === 'string' ? result : 'Error'}</Text>
    </MessageResponse>
  )
}

function createRegisteredTool(entry: ReplRegisteredTool): Tool {
  const inputSchema = z.object({}).passthrough()
  const tool = buildTool({
    name: `eval_registered__${entry.name}`,
    maxResultSizeChars: 1e5,
    async prompt() {
      return entry.description
    },
    async description() {
      return entry.description
    },
    inputSchema,
    inputJSONSchema: entry.schema as Tool['inputJSONSchema'],
    isEnabled() {
      return true
    },
    isConcurrencySafe() {
      return false
    },
    isReadOnly() {
      return false
    },
    toAutoClassifierInput(input) {
      const keys = Object.keys(input)
      return keys.length > 0 ? `${entry.name}(${keys.join(', ')})` : entry.name
    },
    async checkPermissions() {
      return {
        behavior: 'ask',
        message: `Execute registered tool "${entry.name}"`,
      }
    },
    async call(input) {
      return { data: await entry.handler(input) }
    },
    userFacingName() {
      return entry.displayName ?? entry.name
    },
    getToolUseSummary() {
      return null
    },
    mapToolResultToToolResultBlockParam(result, toolUseID) {
      let content: string
      try {
        content = jsonStringify(result)
      } catch {
        content = String(result)
      }
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content,
      }
    },
    renderToolUseMessage(input) {
      try {
        const args = jsonStringify(input, null, 2)
        return `${entry.name}(${args})`
      } catch {
        return `${entry.name}(...)`
      }
    },
    renderToolResultMessage,
    renderToolUseRejectedMessage() {
      return (
        <MessageResponse>
          <Text color="warning">Rejected</Text>
        </MessageResponse>
      )
    },
    renderToolUseErrorMessage,
    renderToolUseProgressMessage() {
      return null
    },
  })
  return tool
}
