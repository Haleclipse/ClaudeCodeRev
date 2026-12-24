/**
 * UserPromptSubmit hooks, including the session title a hook can return.
 */
import { randomUUID } from 'crypto'
import type { UserPromptSubmitHookInput } from 'src/entrypoints/agentSdkTypes.js'
import { getSessionId } from '../../../bootstrap/state.js'
import { renameJobForSession } from '../../../jobs/state.js'
import type { ToolUseContext } from '../../../Tool.js'
import type { PromptRequest, PromptResponse } from '../../../types/hooks.js'
import { logForDebugging } from '../../debug.js'
import {
  type AggregatedHookResult,
  createBaseHookInput,
  executeHooks,
  hasHookForEvent,
} from '../../hooks.js'
import { TOOL_HOOK_EXECUTION_TIMEOUT_MS } from '../hookTimeouts.js'
import {
  getCurrentSessionTitle,
  saveAgentName,
  saveCustomTitle,
} from '../../sessionStorage.js'
import { isTeammate } from '../../teammate.js'

const MAX_HOOK_SESSION_TITLE_LENGTH = 200

function sanitizeHookSessionTitle(title: string): string {
  return [...title.replace(/[\x00-\x1f\x7f-\x9f]/g, '')]
    .slice(0, MAX_HOOK_SESSION_TITLE_LENGTH)
    .join('')
}

/**
 * Apply a session title returned by a UserPromptSubmit hook (same effect as
 * /rename). Control characters are stripped and the title is capped; nothing
 * happens in teammate processes or when the title is unchanged.
 */
export async function applyHookSessionTitle(title: string): Promise<void> {
  if (isTeammate()) return
  const sanitized = sanitizeHookSessionTitle(title)
  if (!sanitized) return
  const sessionId = getSessionId()
  const currentTitle = getCurrentSessionTitle(sessionId)
  if (sanitized === (currentTitle && sanitizeHookSessionTitle(currentTitle)))
    return
  logForDebugging(`Hook sessionTitle applied (${[...sanitized].length} chars)`)
  await saveCustomTitle(sessionId, sanitized, undefined, 'hook')
  await saveAgentName(sessionId, sanitized, undefined, 'hook')
  await renameJobForSession(sessionId, sanitized, 'user')
}

/**
 * Execute start hooks if configured
 * @param prompt The user prompt that will be passed to the tool
 * @param permissionMode Permission mode from toolPermissionContext
 * @param toolUseContext ToolUseContext for prompt-based hooks
 * @returns Async generator that yields progress messages and hook results
 */
export async function* executeUserPromptSubmitHooks(
  prompt: string,
  permissionMode: string,
  toolUseContext: ToolUseContext,
  requestPrompt?: (
    sourceName: string,
    toolInputSummary?: string | null,
  ) => (request: PromptRequest) => Promise<PromptResponse>,
): AsyncGenerator<AggregatedHookResult> {
  const appState = toolUseContext.getAppState()
  const sessionId = toolUseContext.agentId ?? getSessionId()
  if (!hasHookForEvent('UserPromptSubmit', appState, sessionId)) {
    return
  }

  const hookInput: UserPromptSubmitHookInput = {
    ...createBaseHookInput(permissionMode),
    hook_event_name: 'UserPromptSubmit',
    prompt,
    session_title: getCurrentSessionTitle(getSessionId()),
  }

  yield* executeHooks({
    hookInput,
    toolUseID: randomUUID(),
    signal: toolUseContext.abortController.signal,
    timeoutMs: TOOL_HOOK_EXECUTION_TIMEOUT_MS,
    toolUseContext,
    requestPrompt,
  })
}
