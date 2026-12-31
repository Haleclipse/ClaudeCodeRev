import type { UUID } from 'crypto'
import { getSessionId } from '../../bootstrap/state.js'
import {
  getBridgeBaseUrlOverride,
  getBridgeTokenOverride,
} from '../../bridge/bridgeConfig.js'
import { getReplBridgeHandle } from '../../bridge/replBridgeHandle.js'
import { getRemoteSessionHandle } from '../../remote/remoteSessionHandle.js'
import { updateSessionName } from '../../utils/concurrentSessions.js'
import { getTranscriptPath } from '../../utils/sessionPaths.js'
import {
  getMaterializedSessionFile,
  saveAgentName,
  saveAiGeneratedTitle,
  saveCustomTitle,
} from '../../utils/sessionStorage.js'

/**
 * Persists this session's name and syncs it wherever the session is shown: the
 * transcript title, the Remote Control session, the agent name, an attached
 * cloud session and the session registry. A name the user gave becomes the
 * custom title; a generated one only the generated title.
 */
export async function applySessionName(
  name: string,
  source: 'user' | 'auto',
): Promise<void> {
  const sessionId = getSessionId() as UUID
  const fullPath = getMaterializedSessionFile() ?? getTranscriptPath()

  if (source === 'user') {
    await saveCustomTitle(sessionId, name, fullPath)
  } else {
    saveAiGeneratedTitle(sessionId, name)
  }

  // Sync title to bridge session on claude.ai/code (best-effort, non-blocking).
  // v2 env-less bridge stores cse_* ids —
  // updateBridgeSessionTitle retags internally for the compat endpoint.
  const bridgeSessionId = getReplBridgeHandle()?.bridgeSessionId
  if (bridgeSessionId) {
    const tokenOverride = getBridgeTokenOverride()
    void import('../../bridge/createSession.js').then(
      ({ updateBridgeSessionTitle }) =>
        updateBridgeSessionTitle(bridgeSessionId, name, {
          baseUrl: getBridgeBaseUrlOverride(),
          getAccessToken: tokenOverride ? () => tokenOverride : undefined,
        }).catch(() => {}),
    )
  }

  // Also persist as the session's agent name for prompt-bar display
  await saveAgentName(sessionId, name, fullPath, source)

  // An attached cloud session keeps its own title; rename that one too.
  const remote = getRemoteSessionHandle()
  if (remote?.kind === 'ccr' && remote.sessionId) {
    const remoteSessionId = remote.sessionId
    void import('../../utils/teleport/api.js').then(({ updateSessionTitle }) =>
      updateSessionTitle(remoteSessionId, name),
    )
  }

  await updateSessionName(name)
}
