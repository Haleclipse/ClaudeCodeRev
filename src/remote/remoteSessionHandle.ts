import { getCaps } from '../bootstrap/state.js'
import type { SDKControlRequestInner } from '../entrypoints/sdk/controlTypes.js'
import type { RemoteMessageContent } from '../utils/teleport/api.js'

type TransportKind = 'ssh' | 'direct' | 'ccr'

/** What a transport hook hands the REPL. */
type RemoteTransport = {
  isRemoteMode: boolean
  sendMessage: (
    content: RemoteMessageContent,
    opts?: { uuid?: string },
  ) => Promise<boolean>
  cancelRequest: () => void
  disconnect: () => void
  // Only the CCR transport has a control request channel
  sendControlRequest?: (request: SDKControlRequestInner) => Promise<unknown>
}

export type ActiveRemoteSessionHandle = {
  kind: TransportKind
  isRemoteMode: true
  viewerOnly: boolean
  sessionId: string | undefined
  sendMessage: RemoteTransport['sendMessage']
  cancelRequest: RemoteTransport['cancelRequest']
  disconnect: RemoteTransport['disconnect']
  sendControlRequest: (request: SDKControlRequestInner) => Promise<unknown>
}

export type RemoteSessionHandle =
  | ActiveRemoteSessionHandle
  | { isRemoteMode: false }

/** The session the REPL is attached to, or null when it runs locally. */
export function getRemoteSessionHandle(): ActiveRemoteSessionHandle | null {
  return getCaps().remote
}

/** Whether the REPL is attached to a cloud session that it can control. */
export function isWritableRemoteSession(): boolean {
  const handle = getRemoteSessionHandle()
  return handle?.kind === 'ccr' && !handle.viewerOnly
}

function unwiredControlRequest(kind: TransportKind): Promise<never> {
  return Promise.reject(
    Error(`sendControlRequest not yet wired for ${kind} transport`),
  )
}

export function toRemoteSessionHandle(
  kind: TransportKind,
  transport: RemoteTransport,
  viewerOnly: boolean,
  sessionId?: string,
): RemoteSessionHandle {
  if (!transport.isRemoteMode) return NO_REMOTE_SESSION
  return {
    kind,
    isRemoteMode: true,
    viewerOnly,
    sessionId,
    sendMessage: transport.sendMessage,
    cancelRequest: transport.cancelRequest,
    disconnect: transport.disconnect,
    sendControlRequest:
      transport.sendControlRequest ?? (() => unwiredControlRequest(kind)),
  }
}

export const NO_REMOTE_SESSION: RemoteSessionHandle = { isRemoteMode: false }
