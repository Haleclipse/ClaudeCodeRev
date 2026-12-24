import type { UUID } from 'crypto'
import { getSessionId } from '../../bootstrap/state.js'
import {
  getBridgeBaseUrlOverride,
  getBridgeTokenOverride,
} from '../../bridge/bridgeConfig.js'
import { renameJobForSession } from '../../jobs/state.js'
import { getRemoteSessionHandle } from '../../remote/remoteSessionHandle.js'
import type { ToolUseContext } from '../../Tool.js'
import type {
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { updateSessionName } from '../../utils/concurrentSessions.js'
import {
  getMessagesAfterCompactBoundary,
  wrapInSystemReminder,
} from '../../utils/messages.js'
import {
  getTranscriptPath,
  saveAgentName,
  saveCustomTitle,
} from '../../utils/sessionStorage.js'
import { isTeammate } from '../../utils/teammate.js'
import { generateSessionName } from './generateSessionName.js'

/** Tells the model the name the user gave this session. */
export function renameSystemReminder(name: string): string {
  return wrapInSystemReminder(
    `The user named this session "${name}". This may indicate the session's focus or intent.`,
  )
}

export async function performRename(
  args: string,
  context: ToolUseContext & LocalJSXCommandContext,
): Promise<{ message: string; newName?: string; isGenerated?: boolean }> {
  // Prevent teammates from renaming - their names are set by team leader
  if (isTeammate()) {
    return {
      message:
        'Cannot rename: This session is a swarm teammate. Teammate names are set by the team leader.',
    }
  }

  const isGenerated = !args || args.trim() === ''
  let newName: string
  if (isGenerated) {
    const generated = await generateSessionName(
      getMessagesAfterCompactBoundary(context.messages),
      context.abortController.signal,
    )
    if (!generated) {
      return {
        message:
          'Could not generate a name: no conversation context yet. Usage: /rename <name>',
      }
    }
    newName = generated
  } else {
    newName = args.trim()
  }

  const sessionId = getSessionId() as UUID
  const fullPath = getTranscriptPath()

  // Always save the custom title (session name)
  await saveCustomTitle(sessionId, newName, fullPath)

  // Sync title to bridge session on claude.ai/code (best-effort, non-blocking).
  // v2 env-less bridge stores cse_* in replBridgeSessionId —
  // updateBridgeSessionTitle retags internally for the compat endpoint.
  const appState = context.getAppState()
  const bridgeSessionId = appState.replBridgeSessionId
  if (bridgeSessionId) {
    const tokenOverride = getBridgeTokenOverride()
    void import('../../bridge/createSession.js').then(
      ({ updateBridgeSessionTitle }) =>
        updateBridgeSessionTitle(bridgeSessionId, newName, {
          baseUrl: getBridgeBaseUrlOverride(),
          getAccessToken: tokenOverride ? () => tokenOverride : undefined,
        }).catch(() => {}),
    )
  }

  // Also persist as the session's agent name for prompt-bar display
  await saveAgentName(sessionId, newName, fullPath)
  context.setAppState(prev => ({
    ...prev,
    standaloneAgentContext: {
      ...prev.standaloneAgentContext,
      name: newName,
    },
  }))

  // An attached cloud session keeps its own title; rename that one too.
  const remote = getRemoteSessionHandle()
  if (remote?.kind === 'ccr' && remote.sessionId) {
    const remoteSessionId = remote.sessionId
    void import('../../utils/teleport/api.js').then(({ updateSessionTitle }) =>
      updateSessionTitle(remoteSessionId, newName),
    )
  }

  // Keep the background job and session registry names in step. The job
  // records a generated name as the user's too
  await renameJobForSession(sessionId, newName, 'user')
  await updateSessionName(newName)

  return { message: `Session renamed to: ${newName}`, newName, isGenerated }
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: ToolUseContext & LocalJSXCommandContext,
  args: string,
): Promise<null> {
  const { message, newName, isGenerated } = await performRename(args, context)
  onDone(message, {
    display: 'system',
    // Only a name the user typed is worth telling the model about
    metaMessages:
      newName && !isGenerated ? [renameSystemReminder(newName)] : undefined,
  })
  return null
}
