import type { SDKMessage } from '../entrypoints/agentSdkTypes.js'
import type {
  SDKControlCancelRequest,
  SDKControlPermissionRequest,
  SDKControlRequest,
  SDKControlRequestInner,
  SDKControlResponse,
} from '../entrypoints/sdk/controlTypes.js'
import {
  logFeatureBad,
  logFeatureOk,
  withFeatureHealth,
} from '../services/analytics/featureHealth.js'
import { logForDebugging } from '../utils/debug.js'
import { logError } from '../utils/log.js'
import {
  type RemoteMessageContent,
  type SendEventResult,
  sendBashCommandToRemoteSession,
  sendEventToRemoteSession,
} from '../utils/teleport/api.js'
import { logRemoteIO } from './remoteIOLog.js'
import {
  SessionsV2Client,
  type SessionsV2ClientCallbacks,
} from './SessionsV2Client.js'

/**
 * Type guard to check if a message is an SDKMessage (not a control message)
 */
function isSDKMessage(
  message:
    | SDKMessage
    | SDKControlRequest
    | SDKControlResponse
    | SDKControlCancelRequest,
): message is SDKMessage {
  return (
    message.type !== 'control_request' &&
    message.type !== 'control_response' &&
    message.type !== 'control_cancel_request'
  )
}

/**
 * Simple permission response for remote sessions.
 * This is a simplified version of PermissionResult for CCR communication.
 */
export type RemotePermissionResponse =
  | {
      behavior: 'allow'
      updatedInput: Record<string, unknown>
    }
  | {
      behavior: 'deny'
      message: string
    }

export type RemoteSessionConfig = {
  sessionId: string
  getAccessToken: () => string
  orgUuid: string
  /** True if session was created with an initial prompt that's being processed */
  hasInitialPrompt?: boolean
  /**
   * When true, this client is a pure viewer. Ctrl+C/Escape do NOT send
   * interrupt to the remote agent; 60s reconnect timeout is disabled;
   * session title is never updated. Used by `claude assistant`.
   */
  viewerOnly?: boolean
  /**
   * True when `--remote` attached to an existing session; its title is left as
   * it is.
   */
  isAttachToExisting?: boolean
  /** Refreshes the OAuth token after a 401 from the event stream */
  onAuth401?: (staleAccessToken: string) => Promise<boolean>
  /**
   * Check of the attached session still running in the background; a
   * rejection ends the connection with its message.
   */
  preflightCheck?: Promise<unknown>
}

export type RemoteSessionCallbacks = {
  /** Called when an SDKMessage is received from the session */
  onMessage: (message: SDKMessage) => void
  /** Called when a permission request is received from CCR */
  onPermissionRequest: (
    request: SDKControlPermissionRequest,
    requestId: string,
  ) => void
  /** Called when the server cancels a pending permission request */
  onPermissionCancelled?: (
    requestId: string,
    toolUseId: string | undefined,
  ) => void
  /** Called when connection is established */
  onConnected?: () => void
  /** Called when connection is lost and cannot be restored */
  onDisconnected?: () => void
  /** Called when the stream drops while reconnect backoff is in progress */
  onReconnecting?: () => void
  /** Called on error */
  onError?: (error: Error) => void
}

/**
 * Manages a remote CCR session.
 *
 * Coordinates:
 * - SSE event stream for receiving messages from CCR
 * - HTTP POST for sending user messages to CCR
 * - Permission request/response flow
 */
export class RemoteSessionManager {
  private client: SessionsV2Client | null = null
  private pendingPermissionRequests: Map<string, SDKControlPermissionRequest> =
    new Map()
  // Control requests we sent, awaiting their response
  private pendingControlRequests: Map<
    string,
    { resolve: (response: unknown) => void; reject: (error: Error) => void }
  > = new Map()

  constructor(
    private readonly config: RemoteSessionConfig,
    private readonly callbacks: RemoteSessionCallbacks,
  ) {}

  /**
   * Connect to the remote session's event stream
   */
  connect(): void {
    logForDebugging(
      `[RemoteSessionManager] Connecting to session ${this.config.sessionId}`,
    )

    const clientCallbacks: SessionsV2ClientCallbacks = {
      onMessage: message => this.handleMessage(message),
      onConnected: () => {
        logForDebugging('[RemoteSessionManager] Connected')
        this.callbacks.onConnected?.()
      },
      onClose: () => {
        logForDebugging('[RemoteSessionManager] Disconnected')
        this.callbacks.onDisconnected?.()
      },
      onReconnecting: () => {
        logForDebugging('[RemoteSessionManager] Reconnecting')
        this.callbacks.onReconnecting?.()
      },
      onError: error => {
        logForDebugging(`[RemoteSessionManager] Stream error: ${error.message}`, {
          level: 'error',
        })
        this.callbacks.onError?.(error)
      },
    }

    this.client = new SessionsV2Client(
      this.config.sessionId,
      this.config.orgUuid,
      this.config.getAccessToken,
      clientCallbacks,
      this.config.onAuth401,
    )

    void this.client.connect()
  }

  /**
   * Handle messages from the event stream
   */
  private handleMessage(
    message:
      | SDKMessage
      | SDKControlRequest
      | SDKControlResponse
      | SDKControlCancelRequest,
  ): void {
    logRemoteIO('in', message)

    // Handle control requests (permission prompts from CCR)
    if (message.type === 'control_request') {
      this.handleControlRequest(message)
      return
    }

    // Handle control cancel requests (server cancelling a pending permission prompt)
    if (message.type === 'control_cancel_request') {
      const { request_id } = message
      const pendingRequest = this.pendingPermissionRequests.get(request_id)
      logForDebugging(
        `[RemoteSessionManager] Permission request cancelled: ${request_id}`,
      )
      this.pendingPermissionRequests.delete(request_id)
      this.callbacks.onPermissionCancelled?.(
        request_id,
        pendingRequest?.tool_use_id,
      )
      return
    }

    // Handle control responses (acknowledgments)
    if (message.type === 'control_response') {
      const { request_id } = message.response
      const pending = this.pendingControlRequests.get(request_id)
      if (pending) {
        this.pendingControlRequests.delete(request_id)
        if (message.response.subtype === 'success') {
          pending.resolve(message.response.response)
        } else {
          pending.reject(Error(message.response.error))
        }
      } else {
        logForDebugging('[RemoteSessionManager] Received control response')
      }
      return
    }

    // Forward SDK messages to callback (type guard ensures proper narrowing)
    if (isSDKMessage(message)) {
      this.callbacks.onMessage(message)
    }
  }

  /**
   * Handle control requests from CCR (e.g., permission requests)
   */
  private handleControlRequest(request: SDKControlRequest): void {
    const { request_id, request: inner } = request

    if (inner.subtype === 'can_use_tool') {
      logForDebugging(
        `[RemoteSessionManager] Permission request for tool: ${inner.tool_name}`,
      )
      this.pendingPermissionRequests.set(request_id, inner)
      this.callbacks.onPermissionRequest(inner, request_id)
      return
    }

    // Send an error response for unrecognized subtypes so the server
    // doesn't hang waiting for a reply that never comes.
    logForDebugging(
      `[RemoteSessionManager] Unsupported control request subtype: ${inner.subtype}`,
    )
    this.client?.sendControlResponse({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id,
        error: `Unsupported control request subtype: ${inner.subtype}`,
      },
    })
  }

  /**
   * Send a user message to the remote session via HTTP POST
   */
  async sendMessage(
    content: RemoteMessageContent,
    opts?: { uuid?: string },
  ): Promise<SendEventResult> {
    logForDebugging(
      `[RemoteSessionManager] Sending message to session ${this.config.sessionId}`,
    )
    logRemoteIO('out', { kind: 'sendMessage', content, opts })

    const result = await sendEventToRemoteSession(
      this.config.sessionId,
      content,
      opts,
    )

    if (!result.ok) {
      logForDebugging(
        `[RemoteSessionManager] Failed to send message to session ${this.config.sessionId}: ${result.reason}`,
        { level: 'error' },
      )
      logFeatureBad('remote_send_message', 'remote_send_message_failed')
    } else {
      logFeatureOk('remote_send_message')
    }

    return result
  }

  /**
   * Send a shell command for the remote session to run without a model turn
   */
  async sendBashCommand(
    input: { command: string; cwd?: string },
    opts?: { uuid?: string },
  ): Promise<SendEventResult> {
    logForDebugging(
      `[RemoteSessionManager] Sending bash_command to session ${this.config.sessionId}`,
    )

    const result = await sendBashCommandToRemoteSession(
      this.config.sessionId,
      input,
      opts,
    )

    if (!result.ok) {
      logForDebugging(
        `[RemoteSessionManager] Failed to send bash_command to session ${this.config.sessionId}: ${result.reason}`,
        { level: 'error' },
      )
      logFeatureBad('remote_send_bash', 'remote_send_bash_failed')
    } else {
      logFeatureOk('remote_send_bash')
    }

    return result
  }

  /**
   * Respond to a permission request from CCR
   */
  respondToPermissionRequest(
    requestId: string,
    result: RemotePermissionResponse,
  ): void {
    const pendingRequest = this.pendingPermissionRequests.get(requestId)
    if (!pendingRequest) {
      logError(
        new Error(
          `[RemoteSessionManager] No pending permission request with ID: ${requestId}`,
        ),
      )
      logFeatureBad(
        'remote_permission_respond',
        'remote_permission_respond_no_pending',
      )
      return
    }

    this.pendingPermissionRequests.delete(requestId)

    const response: SDKControlResponse = {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: {
          behavior: result.behavior,
          ...(result.behavior === 'allow'
            ? { updatedInput: result.updatedInput }
            : { message: result.message }),
        },
      },
    }

    logForDebugging(
      `[RemoteSessionManager] Sending permission response: ${result.behavior}`,
    )
    logRemoteIO('out', response)

    this.client?.sendControlResponse(response)
    logFeatureOk('remote_permission_respond')
  }

  /**
   * Check if connected to the remote session
   */
  isConnected(): boolean {
    return this.client?.isConnected() ?? false
  }

  /**
   * Send an interrupt signal to cancel the current request on the remote session
   */
  cancelSession(): void {
    logForDebugging('[RemoteSessionManager] Sending interrupt signal')
    logRemoteIO('out', { kind: 'control_request', subtype: 'interrupt' })
    this.client?.sendControlRequest({ subtype: 'interrupt' })
  }

  /**
   * Send a control request and resolve with the payload of its response
   */
  sendControlRequest(request: SDKControlRequestInner): Promise<unknown> {
    return withFeatureHealth('remote_control_rpc', async () => {
      logRemoteIO('out', { kind: 'control_request', ...request })
      const requestId = this.client?.sendControlRequest(request)
      if (requestId == null) {
        throw Error('[RemoteSessionManager] Cannot send: not connected')
      }
      return new Promise((resolve, reject) => {
        this.pendingControlRequests.set(requestId, {
          resolve: response => resolve(response),
          reject,
        })
      })
    })
  }

  /**
   * Get the session ID
   */
  getSessionId(): string {
    return this.config.sessionId
  }

  /**
   * Disconnect from the remote session
   */
  disconnect(): void {
    logForDebugging('[RemoteSessionManager] Disconnecting')
    this.client?.close()
    this.client = null
    this.pendingPermissionRequests.clear()
    for (const pending of this.pendingControlRequests.values()) {
      pending.reject(Error('[RemoteSessionManager] Disconnected'))
    }
    this.pendingControlRequests.clear()
  }

  /**
   * Force reconnect the event stream.
   * Useful when the subscription becomes stale after container shutdown.
   */
  reconnect(): void {
    logForDebugging('[RemoteSessionManager] Reconnecting SSE stream')
    this.client?.reconnect()
  }
}

/**
 * Create a remote session config from OAuth tokens
 */
export function createRemoteSessionConfig(
  sessionId: string,
  getAccessToken: () => string,
  orgUuid: string,
  hasInitialPrompt = false,
  viewerOnly = false,
  isAttachToExisting = false,
  preflightCheck?: Promise<unknown>,
  onAuth401?: (staleAccessToken: string) => Promise<boolean>,
): RemoteSessionConfig {
  return {
    sessionId,
    getAccessToken,
    onAuth401,
    orgUuid,
    hasInitialPrompt,
    viewerOnly,
    isAttachToExisting,
    preflightCheck,
  }
}
