/**
 * UserPromptExpansion hooks: run when a user-typed slash command expands into
 * a prompt.
 */
import { randomUUID } from 'crypto'
import type { UserPromptExpansionHookInput } from 'src/entrypoints/agentSdkTypes.js'
import { getSessionId } from '../../../bootstrap/state.js'
import type { ToolUseContext } from '../../../Tool.js'
import {
  type AggregatedHookResult,
  createBaseHookInput,
  executeHooks,
  hasHookForEvent,
} from '../../hooks.js'
import { TOOL_HOOK_EXECUTION_TIMEOUT_MS } from '../hookTimeouts.js'

export async function* executeUserPromptExpansionHooks(
  expansionType: 'slash_command' | 'mcp_prompt',
  commandName: string,
  commandArgs: string,
  commandSource: string | undefined,
  prompt: string,
  permissionMode: string,
  toolUseContext: ToolUseContext,
): AsyncGenerator<AggregatedHookResult> {
  const appState = toolUseContext.getAppState()
  const sessionId = toolUseContext.agentId ?? getSessionId()
  if (!hasHookForEvent('UserPromptExpansion', appState, sessionId)) {
    return
  }

  const hookInput: UserPromptExpansionHookInput = {
    ...createBaseHookInput(permissionMode),
    hook_event_name: 'UserPromptExpansion',
    expansion_type: expansionType,
    command_name: commandName,
    command_args: commandArgs,
    command_source: commandSource,
    prompt,
  }

  yield* executeHooks({
    hookInput,
    toolUseID: randomUUID(),
    signal: toolUseContext.abortController.signal,
    timeoutMs: TOOL_HOOK_EXECUTION_TIMEOUT_MS,
    toolUseContext,
  })
}
