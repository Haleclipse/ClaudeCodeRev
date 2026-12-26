/**
 * Client for a CCR session's event transport: events are read from the SSE
 * stream GET /v1/code/sessions/{id}/events/stream and sent with
 * POST /v1/code/sessions/{id}/events.
 */

import { randomUUID } from 'crypto'
import {
  parseSSEFrames,
  type StreamClientEvent,
} from '../cli/transports/SSETransport.js'
import { getOauthConfig } from '../constants/oauth.js'
import type { SDKMessage } from '../entrypoints/agentSdkTypes.js'
import type {
  SDKControlCancelRequest,
  SDKControlRequest,
  SDKControlRequestInner,
  SDKControlResponse,
} from '../entrypoints/sdk/controlTypes.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage, toError } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import { getProxyFetchOptions } from '../utils/proxy.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import { getClaudeCodeUserAgent } from '../utils/userAgent.js'

// Delay before the first reconnect; doubles on each attempt up to the maximum
const RECONNECT_BASE_DELAY_MS = 1000
const RECONNECT_MAX_DELAY_MS = 30000
const MAX_RECONNECT_ATTEMPTS = 5
// The stream is reconnected when no frame arrives for this long
const LIVENESS_TIMEOUT_MS = 45000
// Connect responses after which the stream is not reconnected
const PERMANENT_HTTP_STATUSES = new Set([401, 403, 404])
const STREAM_DECODE_OPTIONS = { stream: true }

type SessionsMessage =
  | SDKMessage
  | SDKControlRequest
  | SDKControlResponse
  | SDKControlCancelRequest

export type SessionsV2ClientCallbacks = {
  onMessage: (message: SessionsMessage) => void
  onClose?: () => void
  onError?: (error: Error) => void
  onConnected?: () => void
  /** Fired when the stream drops and a reconnect is scheduled. onClose fires
   *  only when the client gives up. */
  onReconnecting?: () => void
}

type ClientState = 'idle' | 'connecting' | 'connected' | 'closed'

function isControlMessage(message: any): boolean {
  return (
    message.type === 'control_request' ||
    message.type === 'control_response' ||
    message.type === 'control_cancel_request'
  )
}

function isSessionsMessage(value: unknown): value is SessionsMessage {
  // Accept any payload with a string `type` field. Downstream handlers
  // (sdkMessageAdapter, RemoteSessionManager) decide what to do with
  // unknown types.
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof value.type === 'string'
  )
}

export class SessionsV2Client {
  private state: ClientState = 'idle'
  private abortController: AbortController | null = null
  private reconnectAttempts = 0
  private reconnectTimer: NodeJS.Timeout | null = null
  private livenessTimer: NodeJS.Timeout | null = null
  private lastSequenceNum = 0

  constructor(
    private readonly sessionId: string,
    private readonly orgUuid: string,
    private readonly getAccessToken: () => string,
    private readonly callbacks: SessionsV2ClientCallbacks,
    /** Refreshes the token after a 401; resolves true when it did. */
    private readonly onAuth401?: (failedToken: string) => Promise<boolean>,
  ) {}

  /**
   * Open the event stream, resuming after the last sequence number seen
   */
  async connect(): Promise<void> {
    if (this.state === 'connecting' || this.state === 'connected') {
      logForDebugging('[SessionsV2Client] Already connecting/connected')
      return
    }

    this.state = 'connecting'

    const url = new URL(
      `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${this.sessionId}/events/stream`,
    )
    if (this.lastSequenceNum > 0) {
      url.searchParams.set('from_sequence_num', String(this.lastSequenceNum))
    }
    const headers: Record<string, string> = {
      ...this.authHeaders(),
      Accept: 'text/event-stream',
    }
    if (this.lastSequenceNum > 0) {
      headers['Last-Event-ID'] = String(this.lastSequenceNum)
    }

    logForDebugging(
      `[SessionsV2Client] Connecting to ${url.href} (from_sequence_num=${this.lastSequenceNum})`,
    )
    this.abortController = new AbortController()
    void this.readStream(url, headers, this.abortController)
  }

  private async readStream(
    url: URL,
    headers: Record<string, string>,
    controller: AbortController,
  ): Promise<void> {
    let response: Response
    try {
      response = await fetch(url.href, {
        method: 'GET',
        headers,
        signal: controller.signal,
        ...getProxyFetchOptions({ url: url.href }),
      })
    } catch (error) {
      if (controller.signal.aborted) return
      logForDebugging(
        `[SessionsV2Client] Connect error: ${errorMessage(error)}`,
        { level: 'error' },
      )
      logFeatureSad('remote_connect', 'remote_connect_request_failed')
      this.callbacks.onError?.(toError(error))
      this.handleStreamEnd()
      return
    }

    if (!response.ok || !response.body) {
      logForDebugging(
        `[SessionsV2Client] HTTP ${response.status} on SSE connect`,
        { level: 'error' },
      )
      void response.body?.cancel()
      if (response.status === 401 && this.onAuth401) {
        logForDebugging('[SessionsV2Client] 401 on SSE connect — refreshing')
        logFeatureBad('remote_connect', 'remote_connect_auth_401')
        await this.onAuth401(this.getAccessToken())
        this.handleStreamEnd()
        return
      }
      if (PERMANENT_HTTP_STATUSES.has(response.status)) {
        logFeatureBad('remote_connect', 'remote_connect_permanent_failure')
        this.state = 'closed'
        this.callbacks.onClose?.()
        return
      }
      logFeatureSad('remote_connect', 'remote_connect_http_error')
      this.handleStreamEnd()
      return
    }

    this.state = 'connected'
    this.reconnectAttempts = 0
    this.resetLivenessTimer()
    logForDebugging('[SessionsV2Client] Connected')
    logFeatureOk('remote_connect')
    this.callbacks.onConnected?.()

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, STREAM_DECODE_OPTIONS)
        const { frames, remaining } = parseSSEFrames(buffer)
        buffer = remaining
        for (const frame of frames) {
          this.resetLivenessTimer()
          if (frame.event && frame.data) {
            this.handleFrame(frame.event, frame.id, frame.data)
          }
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return
      logForDebugging(
        `[SessionsV2Client] Stream read error: ${errorMessage(error)}`,
        { level: 'error' },
      )
      logFeatureSad('remote_connect', 'remote_connect_stream_error')
    } finally {
      reader.releaseLock()
    }
    if (!controller.signal.aborted) {
      logForDebugging('[SessionsV2Client] Stream ended')
      this.handleStreamEnd()
    }
  }

  /**
   * Handle one SSE frame. client_event advances the resume position;
   * ephemeral_event does not.
   */
  private handleFrame(
    eventType: string,
    id: string | undefined,
    data: string,
  ): void {
    let parsed: unknown
    try {
      parsed = jsonParse(data)
    } catch (error) {
      logError(
        Error(
          `[SessionsV2Client] Failed to parse ${eventType} frame: ${errorMessage(error)}`,
        ),
      )
      logFeatureSad('remote_connect', 'remote_connect_frame_parse_failed')
      return
    }

    switch (eventType) {
      case 'client_event': {
        const event = parsed as StreamClientEvent
        const sequenceNum = parseInt(id ?? String(event.sequence_num), 10)
        if (!isNaN(sequenceNum) && sequenceNum > this.lastSequenceNum) {
          this.lastSequenceNum = sequenceNum
        }
        if (!isSessionsMessage(event.payload)) {
          logForDebugging(
            `[SessionsV2Client] Dropping client_event with no payload.type (event_type=${event.event_type})`,
          )
          return
        }
        // Control messages are only taken from the worker
        if (isControlMessage(event.payload) && event.source !== 'worker') {
          logForDebugging(
            `[SessionsV2Client] Dropping ${(event.payload as { type: string }).type} from source=${event.source}`,
          )
          return
        }
        this.callbacks.onMessage(event.payload)
        return
      }
      case 'ephemeral_event': {
        const event = parsed as StreamClientEvent
        if (isSessionsMessage(event.payload)) {
          this.callbacks.onMessage(event.payload)
        }
        return
      }
      case 'session_update':
      case 'delivery_update':
      case 'catch_up_truncated':
        logForDebugging(`[SessionsV2Client] Ignoring ${eventType} frame`)
        return
      default:
        logForDebugging(
          `[SessionsV2Client] Unknown SSE event type '${eventType}'`,
          { level: 'warn' },
        )
        return
    }
  }

  private handleStreamEnd(): void {
    this.clearLivenessTimer()
    if (this.state === 'closed') return

    this.abortController = null
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      logForDebugging(
        `[SessionsV2Client] Reconnect budget exhausted (${MAX_RECONNECT_ATTEMPTS}), closing`,
      )
      logFeatureBad('remote_connect', 'remote_connect_reconnect_exhausted')
      this.state = 'closed'
      this.callbacks.onClose?.()
      return
    }

    this.reconnectAttempts++
    this.state = 'idle'
    const delay = Math.min(
      RECONNECT_BASE_DELAY_MS * 2 ** (this.reconnectAttempts - 1),
      RECONNECT_MAX_DELAY_MS,
    )
    logForDebugging(
      `[SessionsV2Client] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}, from_sequence_num=${this.lastSequenceNum})`,
    )
    this.callbacks.onReconnecting?.()
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect()
    }, delay)
  }

  private onLivenessTimeout = (): void => {
    this.livenessTimer = null
    logForDebugging('[SessionsV2Client] Liveness timeout, reconnecting', {
      level: 'warn',
    })
    this.abortController?.abort()
    this.abortController = null
    this.handleStreamEnd()
  }

  private resetLivenessTimer(): void {
    this.clearLivenessTimer()
    this.livenessTimer = setTimeout(this.onLivenessTimeout, LIVENESS_TIMEOUT_MS)
  }

  private clearLivenessTimer(): void {
    if (this.livenessTimer) {
      clearTimeout(this.livenessTimer)
      this.livenessTimer = null
    }
  }

  /**
   * POST one event to the session. Returns the sequence number the server
   * assigned, or null if the request failed.
   */
  private async sendEvent(
    payload: unknown,
  ): Promise<{ sequence_num: number } | null> {
    if (this.state === 'closed') {
      logForDebugging('[SessionsV2Client] Cannot send: closed', {
        level: 'warn',
      })
      logFeatureBad('remote_send_event', 'remote_send_event_closed')
      return null
    }

    const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${this.sessionId}/events`
    const body = { session_id: this.sessionId, events: [{ payload }] }
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: this.authHeaders(),
        body: jsonStringify(body),
        signal: AbortSignal.timeout(30000),
        ...getProxyFetchOptions({ url }),
      })
      if (!response.ok) {
        void response.body?.cancel()
        if (response.status === 401 && this.onAuth401) {
          logForDebugging(
            '[SessionsV2Client] 401 on POST — refreshing + retry',
          )
          if (await this.onAuth401(this.getAccessToken())) {
            const retry = await fetch(url, {
              method: 'POST',
              headers: this.authHeaders(),
              body: jsonStringify(body),
              signal: AbortSignal.timeout(30000),
              ...getProxyFetchOptions({ url }),
            })
            if (retry.ok) {
              const retried = (await retry.json()) as {
                results?: Array<{ sequence_num?: number | string }>
              }
              const first = retried.results?.[0]
              const retriedNum = first
                ? parseInt(String(first.sequence_num), 10)
                : NaN
              logFeatureOk('remote_send_event')
              return { sequence_num: isNaN(retriedNum) ? 0 : retriedNum }
            }
            void retry.body?.cancel()
          }
        }
        logForDebugging(
          `[SessionsV2Client] POST /events returned ${response.status}`,
          { level: 'warn' },
        )
        logFeatureBad('remote_send_event', 'remote_send_event_http_error')
        return null
      }
      const data = (await response.json()) as {
        results?: Array<{ sequence_num?: number | string }>
      }
      const result = data.results?.[0]
      const sequenceNum = result
        ? parseInt(String(result.sequence_num), 10)
        : NaN
      logFeatureOk('remote_send_event')
      return { sequence_num: isNaN(sequenceNum) ? 0 : sequenceNum }
    } catch (error) {
      logForDebugging(
        `[SessionsV2Client] POST /events failed: ${errorMessage(error)}`,
        { level: 'warn' },
      )
      logFeatureBad('remote_send_event', 'remote_send_event_request_failed')
      return null
    }
  }

  /**
   * Send a control response back to the session
   */
  sendControlResponse(response: SDKControlResponse): void {
    logForDebugging('[SessionsV2Client] Sending control_response')
    void this.sendEvent({ ...response, uuid: randomUUID() })
  }

  /**
   * Send a control request to the session (e.g., interrupt). Returns the
   * request ID, or null once the client is closed.
   */
  sendControlRequest(request: SDKControlRequestInner): string | null {
    if (this.state === 'closed') {
      logForDebugging('[SessionsV2Client] Cannot send control_request: closed', {
        level: 'warn',
      })
      return null
    }

    const requestId = randomUUID()
    const controlRequest = {
      type: 'control_request',
      request_id: requestId,
      request,
      uuid: randomUUID(),
    }

    logForDebugging(
      `[SessionsV2Client] Sending control_request: ${request.subtype}`,
    )
    void this.sendEvent(controlRequest)
    return requestId
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.state === 'connected'
  }

  /**
   * Close the stream and stop reconnecting
   */
  close(): void {
    logForDebugging('[SessionsV2Client] Closing')
    this.state = 'closed'
    this.clearLivenessTimer()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.abortController?.abort()
    this.abortController = null
  }

  /**
   * Force reconnect - drops the current stream and opens a new one.
   * Useful when the subscription becomes stale (e.g., after container shutdown).
   */
  reconnect(): void {
    logForDebugging('[SessionsV2Client] Force reconnect')
    this.reconnectAttempts = 0
    this.clearLivenessTimer()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.abortController?.abort()
    this.abortController = null
    this.state = 'idle'
    void this.connect()
  }

  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.getAccessToken()}`,
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      'x-organization-uuid': this.orgUuid,
      'User-Agent': getClaudeCodeUserAgent(),
    }
  }
}
