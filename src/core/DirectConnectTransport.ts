/**
 * Agent SDK transport talking to a `claude` direct connect server over a
 * WebSocket.
 */

import type { Transport } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod/v4'
import { AbortError } from '../entrypoints/agentSdkTypes.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import { toError } from '../utils/errors.js'
import { lazySchema } from '../utils/lazySchema.js'
import { logForSdkDebugging } from '../utils/sdkDebug.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import { Stream } from '../utils/stream.js'

const CONNECT_TIMEOUT_MS = 15000

const createSessionResponseSchema = lazySchema(() =>
  z.object({
    session_id: z.string(),
    ws_url: z.string(),
    work_dir: z.string().optional(),
    session_key: z.string().optional(),
  }),
)

export class DirectConnectError extends Error {
  readonly code: string | undefined
  constructor(message: string, code?: string) {
    super(message)
    this.name = 'DirectConnectError'
    this.code = code
  }
}

export type DirectConnectOptions = {
  serverUrl: string
  authToken?: string
  cwd?: string
  sessionKey?: string
  permissionMode?: string
  abortController?: AbortController
  deleteSessionOnClose?: boolean
}

/** Server URL and token of a `cc://host/token` or plain server address */
export function parseDirectConnectUrl(url: string): {
  serverUrl: string
  authToken: string | undefined
} {
  if (url.startsWith('cc://')) {
    const rest = url.slice(5)
    const parsed = new URL(`http://${rest}`)
    const token = parsed.pathname.slice(1) || undefined
    return { serverUrl: `http://${parsed.host}`, authToken: token }
  }
  if (url.startsWith('cc+unix://')) {
    throw new DirectConnectError(
      'Unix socket connect (cc+unix://) is not supported by the SDK transport',
    )
  }
  const withScheme = /^https?:\/\//i.test(url) ? url : `http://${url}`
  const parsed = new URL(withScheme)
  return {
    serverUrl: `${parsed.protocol}//${parsed.host}`,
    authToken: undefined,
  }
}

async function createRemoteSession(options: DirectConnectOptions) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  }
  if (options.authToken) {
    headers.authorization = `Bearer ${options.authToken}`
  }
  const body: Record<string, string> = {}
  if (options.cwd) body.cwd = options.cwd
  if (options.sessionKey) body.session_key = options.sessionKey
  if (options.permissionMode) body.permission_mode = options.permissionMode
  let response: Response
  try {
    response = await fetch(`${options.serverUrl}/sessions`, {
      method: 'POST',
      headers,
      body: jsonStringify(body),
    })
  } catch (error) {
    throw new DirectConnectError(
      `Failed to connect to server at ${options.serverUrl}: ${error instanceof Error ? error.message : String(error)}`,
      'session_create_failed',
    )
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new DirectConnectError(
      `Failed to create session: ${response.status} ${response.statusText}${text ? ` — ${text}` : ''}`,
      'session_create_failed',
    )
  }
  const result = createSessionResponseSchema().safeParse(await response.json())
  if (!result.success) {
    throw new DirectConnectError(
      `Invalid session response: ${result.error.message}`,
      'session_create_invalid_response',
    )
  }
  return {
    sessionId: result.data.session_id,
    wsUrl: result.data.ws_url,
    workDir: result.data.work_dir,
  }
}

async function deleteRemoteSession(
  serverUrl: string,
  sessionId: string,
  authToken?: string,
): Promise<void> {
  const headers: Record<string, string> = {}
  if (authToken) headers.authorization = `Bearer ${authToken}`
  try {
    await fetch(`${serverUrl}/sessions/${sessionId}`, {
      method: 'DELETE',
      headers,
    })
  } catch {}
}

export class DirectConnectTransport implements Transport {
  private ws?: WebSocket
  private sessionId?: string
  private workDir?: string
  private abortController: AbortController
  private readyState = false
  private closed = false
  private exitError?: Error
  private messages = new Stream<any>()
  private readyPromise: Promise<void>
  private readyResolve?: () => void
  private readyReject?: (error: Error) => void
  private abortHandler?: () => void
  private partialChunks: string[] = []
  /** transport_direct_connect is reported once per instance. */
  private telemetryEmitted = false

  constructor(private options: DirectConnectOptions) {
    this.abortController = options.abortController ?? new AbortController()
    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
    })
    this.readyPromise.catch(() => {})
    void this.initialize()
  }

  get ready(): Promise<void> {
    return this.readyPromise
  }

  getSessionId(): string | undefined {
    return this.sessionId
  }

  getWorkDir(): string | undefined {
    return this.workDir
  }

  private async initialize(): Promise<void> {
    if (this.abortController.signal.aborted) {
      this.failInit(new AbortError('Connection aborted'))
      return
    }
    this.abortHandler = () => {
      this.close()
      this.exitError = new AbortError('Connection aborted by user')
    }
    this.abortController.signal.addEventListener('abort', this.abortHandler)
    let wsUrl: string
    try {
      const session = await createRemoteSession(this.options)
      this.sessionId = session.sessionId
      this.workDir = session.workDir
      wsUrl = session.wsUrl
    } catch (error) {
      const err = toError(error)
      if (!(err instanceof AbortError)) {
        const errorCode =
          err instanceof DirectConnectError && err.code
            ? err.code
            : 'session_create_failed'
        this.emitTelemetry('bad', errorCode)
      }
      this.failInit(err)
      return
    }
    // Closed while the session was being created
    if (this.closed) {
      if (this.options.deleteSessionOnClose && this.sessionId) {
        void deleteRemoteSession(
          this.options.serverUrl,
          this.sessionId,
          this.options.authToken,
        )
      }
      return
    }
    const headers: Record<string, string> = {}
    if (this.options.authToken) {
      headers.authorization = `Bearer ${this.options.authToken}`
    }
    const ws = new WebSocket(wsUrl, { headers } as any)
    this.ws = ws
    const timeout = setTimeout(
      (transport: DirectConnectTransport, socket: WebSocket) => {
        if (!transport.readyState) {
          socket.close()
          const error = new DirectConnectError(
            `WebSocket connection timeout after ${CONNECT_TIMEOUT_MS}ms`,
          )
          transport.exitError = error
          transport.readyReject?.(error)
          transport.emitTelemetry('bad', 'connect_timeout')
        }
      },
      CONNECT_TIMEOUT_MS,
      this,
      ws,
    )
    ws.addEventListener('open', () => {
      clearTimeout(timeout)
      this.readyState = true
      logForSdkDebugging(
        `[DirectConnectTransport] Connected to ${this.options.serverUrl}, session=${this.sessionId}`,
      )
      this.readyResolve?.()
      this.emitTelemetry('ok')
    })
    ws.addEventListener('message', event => {
      const data = typeof event.data === 'string' ? event.data : ''
      if (data.indexOf('\n') === -1) {
        if (data) this.partialChunks.push(data)
        return
      }
      const buffered = this.partialChunks.join('') + data
      this.partialChunks.length = 0
      const lines = buffered.split('\n')
      const rest = lines.pop() ?? ''
      if (rest) this.partialChunks.push(rest)
      for (const line of lines) {
        if (!line) continue
        let message: unknown
        try {
          message = jsonParse(line)
        } catch (error) {
          logForSdkDebugging(
            `DirectConnect: dropped malformed JSON line (${line.length} bytes): ${error}`,
          )
          continue
        }
        this.messages.enqueue(message)
      }
    })
    ws.addEventListener('error', () => {
      clearTimeout(timeout)
      const error = new DirectConnectError('WebSocket connection error')
      this.exitError = error
      this.readyReject?.(error)
      this.messages.done()
      if (!this.readyState) this.emitTelemetry('bad', 'ws_error')
    })
    ws.addEventListener('close', event => {
      const wasReady = this.readyState
      this.readyState = false
      this.closed = true
      const abnormal = event.code !== 1000 && event.code !== 1001
      if (abnormal && !this.exitError) {
        this.exitError = new DirectConnectError(
          `WebSocket closed abnormally: ${event.code} ${event.reason}`,
        )
      }
      this.messages.done()
      if (wasReady && abnormal && !this.abortController.signal.aborted) {
        this.emitTelemetry('sad', 'ws_closed_abnormally')
      }
    })
  }

  private emitTelemetry(
    level: 'ok' | 'bad' | 'sad',
    errorCode?: string,
  ): void {
    if (this.telemetryEmitted) return
    this.telemetryEmitted = true
    if (level === 'ok') logFeatureOk('transport_direct_connect')
    else if (level === 'bad') {
      logFeatureBad('transport_direct_connect', errorCode ?? 'unknown')
    } else logFeatureSad('transport_direct_connect', errorCode ?? 'unknown')
  }

  private failInit(error: Error): void {
    this.exitError = error
    this.closed = true
    this.readyReject?.(error)
    this.messages.done()
  }

  async write(data: string): Promise<void> {
    if (this.abortController.signal.aborted) {
      throw new AbortError('Operation aborted')
    }
    if (!this.readyState) await this.readyPromise
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new DirectConnectError('Transport is not ready for writing')
    }
    this.ws.send(data)
  }

  isReady(): boolean {
    return this.readyState && this.ws?.readyState === WebSocket.OPEN
  }

  endInput(): void {}

  [Symbol.dispose](): void {
    this.close()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.readyState = false
    if (this.abortHandler) {
      this.abortController.signal.removeEventListener(
        'abort',
        this.abortHandler,
      )
      this.abortHandler = undefined
    }
    if (!this.abortController.signal.aborted) this.abortController.abort()
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close(1000, 'Normal closure')
    }
    this.messages.done()
    if (this.options.deleteSessionOnClose && this.sessionId) {
      void deleteRemoteSession(
        this.options.serverUrl,
        this.sessionId,
        this.options.authToken,
      )
    }
  }

  async *readMessages(): AsyncGenerator<any, void, unknown> {
    yield* this.messages
    if (this.exitError) throw this.exitError
  }
}
