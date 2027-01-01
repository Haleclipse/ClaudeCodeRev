import * as React from 'react'
import { AgentsMenu } from '../../components/agents/AgentsMenu.js'
import type { ToolUseContext } from '../../Tool.js'
import { getTools } from '../../tools.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: ToolUseContext,
): Promise<React.ReactNode> {
  const permissionContext = context.getToolPermissionContext()
  const tools = getTools(permissionContext)

  return (
    <AgentsMenu tools={tools} onExit={onDone} toolUseContext={context} />
  )
}
