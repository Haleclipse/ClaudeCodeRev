/* eslint-disable eslint-plugin-n/no-unsupported-features/node-builtins */
/**
 * CONNECT-over-WebSocket relay for the CCR egress gateway.
 *
 * Listens on localhost TCP, accepts HTTP CONNECT from curl/gh/kubectl/etc,
 * and tunnels bytes over WebSocket to the CCR egress gateway endpoint.
 * The CCR server-side terminates the tunnel, MITMs TLS, injects org-configured
 * credentials (e.g. DD-API-KEY), and forwards to the real upstream.
 *
 * WHY WebSocket and not raw CONNECT: CCR ingress is GKE L7 with path-prefix
 * routing; there's no connect_matcher in cdk-constructs. The session-ingress
 * tunnel (sessions/tunnel/v1alpha/tunnel.proto) already uses this pattern.
 *
 * Protocol: bytes are wrapped in UpstreamProxyChunk protobuf messages
 * (`message UpstreamProxyChunk { bytes data = 1; }`) for compatibility with
 * gateway.NewWebSocketStreamAdapter on the server side.
 */

import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import { logForDebugging } from '../utils/debug.js'
import { getWebSocketTLSOptions } from '../utils/mtls.js'
import { getWebSocketProxyUrl } from '../utils/proxy.js'
import { textBefore } from '../utils/stringUtils.js'

// The CCR container runs behind an egress gateway — direct outbound is
// blocked, so the WS upgrade must go through the same HTTP CONNECT proxy
// everything else uses. Bun's native WebSocket takes a proxy URL directly.

// The surface the tunnel code touches, with onX property-style handlers
type WebSocketLike = Pick<
  WebSocket,
  | 'onopen'
  | 'onmessage'
  | 'onerror'
  | 'onclose'
  | 'send'
  | 'close'
  | 'readyState'
  | 'binaryType'
  | 'bufferedAmount'
>

// Envoy per-request buffer cap. Week-1 Datadog payloads won't hit this, but
// design for it so git-push doesn't need a relay rewrite.
const MAX_CHUNK_BYTES = 512 * 1024

// Sidecar idle timeout is 50s; ping well inside that.
const PING_INTERVAL_MS = 30_000

/** Tunnel opening, upstream backpressure and connection pool limits */
export type RelayLimits = {
  /** Handshake timeout of one WebSocket open attempt */
  openTimeoutMs: number
  /** Open attempts per request, the first included */
  openMaxAttempts: number
  /** Delay before the first retry; doubles on each further one */
  openBackoffBaseMs: number
  /** WebSocket bufferedAmount above which client bytes are queued */
  sendHighWater: number
  /** bufferedAmount at which queued bytes are sent again */
  sendLowWater: number
  drainPollMs: number
  /** Queued bytes past which the request is given up */
  pendingBytesCap: number
  /** Idle tunnels kept for reuse; 0 disables pooling */
  poolMax: number
  poolIdleTtlMs: number
}

const DEFAULT_RELAY_LIMITS: RelayLimits = {
  openTimeoutMs: 10000,
  openMaxAttempts: 3,
  openBackoffBaseMs: 100,
  sendHighWater: 4194304,
  sendLowWater: 1048576,
  drainPollMs: 50,
  pendingBytesCap: 33554432,
  poolMax: 0,
  poolIdleTtlMs: 30000,
}

/**
 * Encode an UpstreamProxyChunk protobuf message by hand.
 *
 * For `message UpstreamProxyChunk { bytes data = 1; }` the wire format is:
 *   tag = (field_number << 3) | wire_type = (1 << 3) | 2 = 0x0a
 *   followed by varint length, followed by the bytes.
 *
 * protobufjs would be the general answer; for a single-field bytes message
 * the hand encoding is 10 lines and avoids a runtime dep in the hot path.
 */
export function encodeChunk(data: Uint8Array): Uint8Array {
  const len = data.length
  // varint encoding of length — most chunks fit in 1–3 length bytes
  const varint: number[] = []
  let n = len
  while (n > 0x7f) {
    varint.push((n & 0x7f) | 0x80)
    n >>>= 7
  }
  varint.push(n)
  const out = new Uint8Array(1 + varint.length + len)
  out[0] = 0x0a
  out.set(varint, 1)
  out.set(data, 1 + varint.length)
  return out
}

/**
 * Decode an UpstreamProxyChunk. Returns the data field, or null if malformed.
 * Tolerates the server sending a zero-length chunk (keepalive semantics).
 */
export function decodeChunk(buf: Uint8Array): Uint8Array | null {
  if (buf.length === 0) return new Uint8Array(0)
  if (buf[0] !== 0x0a) return null
  let len = 0
  let shift = 0
  let i = 1
  while (i < buf.length) {
    const b = buf[i]!
    len |= (b & 0x7f) << shift
    i++
    if ((b & 0x80) === 0) break
    shift += 7
    if (shift > 28) return null
  }
  if (i + len > buf.length) return null
  return buf.subarray(i, i + len)
}

export type UpstreamProxyRelay = {
  port: number
  stop: () => void
}

/** An idle tunnel kept open for a later request */
type PooledTunnel = {
  ws: WebSocketLike
  pinger: ReturnType<typeof setInterval>
  idleSince: number
}

type ConnState = {
  ws?: WebSocketLike
  connectBuf: Buffer
  pinger?: ReturnType<typeof setInterval>
  // Bytes that arrived after the CONNECT header but before the tunnel opened,
  // or while upstream is backed up. TCP can coalesce CONNECT + ClientHello
  // into one packet, and the socket's data callback can fire again while the
  // WS handshake is still in flight. Both cases would silently drop bytes
  // without this buffer.
  pending: Buffer[]
  pendingBytes: number
  wsOpen: boolean
  // Set once the server's 200 Connection Established has been forwarded and
  // the tunnel is carrying TLS. After that, writing a plaintext 502 would
  // corrupt the client's TLS stream — just close instead.
  established: boolean
  // WS onerror is always followed by onclose; without a guard the second
  // handler would sock.end() an already-ended socket. First caller wins.
  closed: boolean
  connectLine: string
  wsAttempt: number
  paused: boolean
  limits: RelayLimits
  pool: PooledTunnel[]
  openTimer?: ReturnType<typeof setTimeout>
  drainTimer?: ReturnType<typeof setInterval>
  // Retries or gives up the pending open; unset once the tunnel is open
  failOrRetry?: (reason: string) => void
}

/**
 * Minimal socket abstraction for the CONNECT parser and WS tunnel plumbing.
 * The implementation handles write backpressure internally: Bun's sock.write()
 * does partial writes and needs explicit tail-queueing.
 */
type ClientSocket = {
  write: (data: Uint8Array | string) => void
  end: () => void
}

function newConnState(limits: RelayLimits, pool: PooledTunnel[]): ConnState {
  return {
    connectBuf: Buffer.alloc(0),
    pending: [],
    pendingBytes: 0,
    wsOpen: false,
    established: false,
    closed: false,
    connectLine: '',
    wsAttempt: 0,
    paused: false,
    limits,
    pool,
  }
}

/**
 * Start the relay. Returns the ephemeral port it bound and a stop function.
 */
export async function startUpstreamProxyRelay(opts: {
  wsUrl: string
  sessionId: string
  token: string
  limits?: Partial<RelayLimits>
}): Promise<UpstreamProxyRelay> {
  const authHeader =
    'Basic ' + Buffer.from(`${opts.sessionId}:${opts.token}`).toString('base64')
  // WS upgrade itself is auth-gated (proto authn: PRIVATE_API) — the gateway
  // wants the session-ingress JWT on the upgrade request, separate from the
  // Proxy-Authorization that rides inside the tunneled CONNECT.
  const wsAuthHeader = `Bearer ${opts.token}`
  const limits = { ...DEFAULT_RELAY_LIMITS, ...opts.limits }

  const relay = startBunRelay(opts.wsUrl, authHeader, wsAuthHeader, limits)

  logForDebugging(`[egress-gateway] relay listening on 127.0.0.1:${relay.port}`)
  return relay
}

function startBunRelay(
  wsUrl: string,
  authHeader: string,
  wsAuthHeader: string,
  limits: RelayLimits,
): UpstreamProxyRelay {
  const pool: PooledTunnel[] = []
  // Bun TCP sockets don't auto-buffer partial writes: sock.write() returns
  // the byte count actually handed to the kernel, and the remainder is
  // silently dropped. When the kernel buffer fills, we queue the tail and
  // let the drain handler flush it. Per-socket because the adapter closure
  // outlives individual handler calls. An end() requested while the tail is
  // still queued is deferred until drain has written it (endAfterDrain).
  type BunState = ConnState & { writeBuf: Uint8Array[]; endAfterDrain: boolean }

  // eslint-disable-next-line custom-rules/require-bun-typeof-guard -- Bun runtime only
  const server = Bun.listen<BunState>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(sock) {
        sock.data = {
          ...newConnState(limits, pool),
          writeBuf: [],
          endAfterDrain: false,
        }
      },
      data(sock, data) {
        const st = sock.data
        if (st.closed) return
        const adapter: ClientSocket = {
          write: payload => {
            const bytes =
              typeof payload === 'string'
                ? Buffer.from(payload, 'utf8')
                : payload
            if (st.writeBuf.length > 0) {
              st.writeBuf.push(bytes)
              return
            }
            const n = sock.write(bytes)
            if (n < bytes.length) st.writeBuf.push(bytes.subarray(n))
          },
          end: () => {
            if (st.writeBuf.length > 0) {
              st.endAfterDrain = true
              return
            }
            sock.end()
          },
        }
        handleData(adapter, st, data, wsUrl, authHeader, wsAuthHeader)
      },
      drain(sock) {
        const st = sock.data
        while (st.writeBuf.length > 0) {
          const chunk = st.writeBuf[0]!
          const n = sock.write(chunk)
          if (n < chunk.length) {
            st.writeBuf[0] = chunk.subarray(n)
            return
          }
          st.writeBuf.shift()
        }
        if (st.endAfterDrain) {
          st.endAfterDrain = false
          sock.end()
        }
      },
      close(sock) {
        const st = sock.data
        if (releaseTunnelToPool(st)) return
        cleanupConn(st)
      },
      error(sock, err) {
        logForDebugging(`[egress-gateway] client socket error: ${err.message}`)
        cleanupConn(sock.data)
      },
    },
  })

  return {
    port: server.port,
    stop: () => {
      closePool(pool)
      server.stop(true)
    },
  }
}

/**
 * Shared per-connection data handler. Phase 1 accumulates the CONNECT request;
 * phase 2 forwards client bytes over the WS tunnel.
 */
function handleData(
  sock: ClientSocket,
  st: ConnState,
  data: Buffer,
  wsUrl: string,
  authHeader: string,
  wsAuthHeader: string,
): void {
  // Phase 1: accumulate until we've seen the full CONNECT request
  // (terminated by CRLF CRLF). curl/gh send this in one packet, but
  // don't assume that.
  if (!st.ws) {
    st.connectBuf = Buffer.concat([st.connectBuf, data])
    const headerEnd = st.connectBuf.indexOf('\r\n\r\n')
    if (headerEnd === -1) {
      // Guard against a client that never sends CRLFCRLF.
      if (st.connectBuf.length > 8192) {
        sock.write('HTTP/1.1 400 Bad Request\r\n\r\n')
        sock.end()
        logFeatureBad(
          'egress_gateway_request',
          'egress_gateway_request_header_too_long',
        )
      }
      return
    }
    const reqHead = st.connectBuf.subarray(0, headerEnd).toString('utf8')
    const firstLine = textBefore(reqHead, '\r\n')
    const m = firstLine.match(/^CONNECT\s+(\S+)\s+HTTP\/1\.[01]$/i)
    if (!m) {
      sock.write('HTTP/1.1 405 Method Not Allowed\r\n\r\n')
      sock.end()
      logFeatureBad(
        'egress_gateway_request',
        'egress_gateway_request_not_connect',
      )
      return
    }
    // Stash any bytes that arrived after the CONNECT header so they can be
    // flushed once the WS is open.
    const trailing = st.connectBuf.subarray(headerEnd + 4)
    if (trailing.length > 0) {
      queuePending(sock, st, Buffer.from(trailing))
    }
    st.connectBuf = Buffer.alloc(0)
    connectTunnel(sock, st, firstLine, wsUrl, authHeader, wsAuthHeader)
    return
  }
  // Phase 2: WS exists. If it isn't OPEN yet or upstream is backed up, queue;
  // the queue is flushed on open / by the drain timer. Otherwise pump client
  // bytes to WS in chunks.
  if (!st.wsOpen || st.paused) {
    queuePending(sock, st, Buffer.from(data))
    return
  }
  forwardToWs(st.ws, data)
  pauseIfBackedUp(st)
}

// Queue client bytes, giving up on the request past the cap
function queuePending(sock: ClientSocket, st: ConnState, data: Buffer): void {
  st.pending.push(data)
  st.pendingBytes += data.length
  if (st.pendingBytes > st.limits.pendingBytesCap) {
    logForDebugging(
      `[egress-gateway] pending buffer cap (${st.limits.pendingBytesCap}) exceeded; aborting request`,
      { level: 'warn' },
    )
    logFeatureBad(
      'egress_gateway_request',
      'egress_gateway_request_pending_overflow',
    )
    if (!st.established) {
      sock.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    }
    st.closed = true
    sock.end()
    cleanupConn(st)
  }
}

// Stop sending directly while the WebSocket holds more than the high water mark
function pauseIfBackedUp(st: ConnState): void {
  if (st.paused || !st.ws) return
  if (st.ws.bufferedAmount > st.limits.sendHighWater) {
    st.paused = true
    st.drainTimer = setInterval(drainPending, st.limits.drainPollMs, st)
  }
}

// Drain timer: once below the low water mark, send queued bytes up to the high
// one; resume direct sending when the queue is empty
function drainPending(st: ConnState): void {
  const ws = st.ws
  if (!ws || ws.readyState !== WebSocket.OPEN || st.closed) {
    clearDrainTimer(st)
    return
  }
  if (ws.bufferedAmount > st.limits.sendLowWater) return
  while (
    st.pending.length > 0 &&
    ws.bufferedAmount <= st.limits.sendHighWater
  ) {
    const buf = st.pending.shift()!
    st.pendingBytes -= buf.length
    forwardToWs(ws, buf)
  }
  if (st.pending.length === 0) {
    st.paused = false
    clearDrainTimer(st)
  }
}

function clearDrainTimer(st: ConnState): void {
  if (st.drainTimer) {
    clearInterval(st.drainTimer)
    st.drainTimer = undefined
  }
}

// Reuse a pooled tunnel for this CONNECT when one is available, else open one
function connectTunnel(
  sock: ClientSocket,
  st: ConnState,
  connectLine: string,
  wsUrl: string,
  authHeader: string,
  wsAuthHeader: string,
): void {
  st.connectLine = connectLine
  const pooled = takePooledTunnel(st)
  if (pooled) {
    st.ws = pooled.ws
    st.wsOpen = true
    st.pinger = pooled.pinger
    bindTunnelHandlers(sock, st, pooled.ws)
    sendConnect(st, pooled.ws, authHeader)
    return
  }
  openTunnel(sock, st, wsUrl, authHeader, wsAuthHeader)
}

// Newest pooled tunnel that is still open and within its idle TTL; dead or
// expired ones are dropped on the way
function takePooledTunnel(st: ConnState): PooledTunnel | undefined {
  const { pool, limits } = st
  while (pool.length > 0) {
    const tunnel = pool.pop()!
    if (tunnel.ws.readyState !== WebSocket.OPEN) {
      clearInterval(tunnel.pinger)
      continue
    }
    if (Date.now() - tunnel.idleSince > limits.poolIdleTtlMs) {
      clearInterval(tunnel.pinger)
      try {
        tunnel.ws.close()
      } catch {
        // already closing
      }
      continue
    }
    return tunnel
  }
  return undefined
}

// When the client disconnects, keep a healthy tunnel for reuse if the pool has
// room. Returns whether it was taken over.
function releaseTunnelToPool(st: ConnState): boolean {
  const ws = st.ws
  if (
    !ws ||
    ws.readyState !== WebSocket.OPEN ||
    !st.established ||
    st.closed ||
    !st.pinger ||
    st.pool.length >= st.limits.poolMax
  ) {
    return false
  }
  clearDrainTimer(st)
  ws.onmessage = null
  ws.onerror = null
  const pool = st.pool
  ws.onclose = () => removeFromPool(pool, ws)
  pool.push({ ws, pinger: st.pinger, idleSince: Date.now() })
  st.ws = undefined
  st.pinger = undefined
  return true
}

function removeFromPool(pool: PooledTunnel[], ws: WebSocketLike): void {
  const index = pool.findIndex(tunnel => tunnel.ws === ws)
  if (index >= 0) {
    clearInterval(pool[index]!.pinger)
    pool.splice(index, 1)
  }
}

function closePool(pool: PooledTunnel[]): void {
  for (const tunnel of pool) {
    clearInterval(tunnel.pinger)
    tunnel.ws.onclose = null
    try {
      tunnel.ws.close()
    } catch {
      // already closing
    }
  }
  pool.length = 0
}

// Forward server bytes to the client and tear the connection down with the
// tunnel
function bindTunnelHandlers(
  sock: ClientSocket,
  st: ConnState,
  ws: WebSocketLike,
): void {
  ws.onmessage = ev => {
    const raw =
      ev.data instanceof ArrayBuffer
        ? new Uint8Array(ev.data)
        : new Uint8Array(Buffer.from(ev.data))
    const payload = decodeChunk(raw)
    if (payload && payload.length > 0) {
      if (!st.established) {
        st.established = true
        logFeatureOk('egress_gateway_request')
      }
      sock.write(payload)
    }
  }

  ws.onerror = ev => {
    const msg = 'message' in ev ? String(ev.message) : 'websocket error'
    logForDebugging(`[egress-gateway] ws error: ${msg}`)
    if (st.closed) return
    st.closed = true
    if (!st.established) {
      logFeatureBad(
        'egress_gateway_request',
        'egress_gateway_request_ws_error',
      )
      sock.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    }
    sock.end()
    cleanupConn(st)
  }

  ws.onclose = () => {
    if (st.closed) return
    st.closed = true
    sock.end()
    cleanupConn(st)
  }
}

// First chunk carries the CONNECT line plus Proxy-Authorization so the server
// can auth the tunnel and know the target host:port. Server responds with its
// own "HTTP/1.1 200" over the tunnel; we just pipe it.
function sendConnect(
  st: ConnState,
  ws: WebSocketLike,
  authHeader: string,
): void {
  const head =
    `${st.connectLine}\r\n` + `Proxy-Authorization: ${authHeader}\r\n` + `\r\n`
  ws.send(encodeChunk(Buffer.from(head, 'utf8')))
  // Flush anything that arrived while the WS handshake was in flight —
  // trailing bytes from the CONNECT packet and any data() callbacks that
  // fired before the open.
  for (const buf of st.pending) {
    forwardToWs(ws, buf)
  }
  st.pending = []
  st.pendingBytes = 0
  pauseIfBackedUp(st)
}

// Open the tunnel WebSocket. A failed or timed-out handshake is retried with
// exponential backoff; after the last attempt the client gets a 502.
function openTunnel(
  sock: ClientSocket,
  st: ConnState,
  wsUrl: string,
  authHeader: string,
  wsAuthHeader: string,
): void {
  // core/websocket/stream.go picks JSON vs binary-proto from the upgrade
  // request's Content-Type header (defaults to JSON). Without application/proto
  // the server protojson.Unmarshals our hand-encoded binary chunks and fails
  // silently with EOF.
  const headers = {
    'Content-Type': 'application/proto',
    Authorization: wsAuthHeader,
  }
  const ws: WebSocketLike = new globalThis.WebSocket(wsUrl, {
    // @ts-expect-error — Bun extension; not in lib.dom WebSocket types
    headers,
    proxy: getWebSocketProxyUrl(wsUrl),
    tls: getWebSocketTLSOptions() || undefined,
  })
  ws.binaryType = 'arraybuffer'
  st.ws = ws
  st.wsOpen = false

  const abandon = () => {
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
    try {
      ws.close()
    } catch {
      // already closing
    }
  }
  const failOrRetry = (reason: string) => {
    if (st.closed) return
    if (st.openTimer) {
      clearTimeout(st.openTimer)
      st.openTimer = undefined
    }
    abandon()
    st.wsAttempt++
    if (st.wsAttempt < st.limits.openMaxAttempts) {
      const delay = st.limits.openBackoffBaseMs * 2 ** (st.wsAttempt - 1)
      logForDebugging(
        `[egress-gateway] ws open failed (${reason}); retry ${st.wsAttempt}/${st.limits.openMaxAttempts - 1} in ${delay}ms`,
      )
      st.openTimer = setTimeout(
        openTunnel,
        delay,
        sock,
        st,
        wsUrl,
        authHeader,
        wsAuthHeader,
      )
      return
    }
    logForDebugging(
      `[egress-gateway] ws open failed (${reason}); attempts exhausted`,
    )
    st.closed = true
    logFeatureBad('egress_gateway_request', 'egress_gateway_request_ws_error')
    sock.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    sock.end()
    cleanupConn(st)
  }
  st.failOrRetry = failOrRetry
  st.openTimer = setTimeout(onOpenTimeout, st.limits.openTimeoutMs, st)

  ws.onopen = () => {
    if (st.closed) return
    if (st.openTimer) {
      clearTimeout(st.openTimer)
      st.openTimer = undefined
    }
    st.failOrRetry = undefined
    st.wsOpen = true
    bindTunnelHandlers(sock, st, ws)
    sendConnect(st, ws, authHeader)
    // Not all WS implementations expose ping(); empty chunk works as an
    // application-level keepalive the server can ignore.
    st.pinger = setInterval(sendKeepalive, PING_INTERVAL_MS, ws)
  }

  ws.onerror = ev => {
    const msg = 'message' in ev ? String(ev.message) : 'websocket error'
    logForDebugging(`[egress-gateway] ws error: ${msg}`)
    failOrRetry(msg)
  }

  ws.onclose = () => failOrRetry('closed before open')
}

function sendKeepalive(ws: WebSocketLike): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(encodeChunk(new Uint8Array(0)))
  }
}

function onOpenTimeout(st: ConnState): void {
  if (st.ws && st.ws.readyState === WebSocket.CONNECTING) {
    logForDebugging('[egress-gateway] ws open timeout')
    st.failOrRetry?.('handshake timeout')
  }
}

function forwardToWs(ws: WebSocketLike, data: Buffer): void {
  if (ws.readyState !== WebSocket.OPEN) return
  for (let off = 0; off < data.length; off += MAX_CHUNK_BYTES) {
    const slice = data.subarray(off, off + MAX_CHUNK_BYTES)
    ws.send(encodeChunk(slice))
  }
}

function cleanupConn(st: ConnState | undefined): void {
  if (!st) return
  st.closed = true
  if (st.pinger) clearInterval(st.pinger)
  if (st.openTimer) {
    clearTimeout(st.openTimer)
    st.openTimer = undefined
  }
  clearDrainTimer(st)
  st.pending = []
  st.pendingBytes = 0
  st.failOrRetry = undefined
  if (st.ws && st.ws.readyState <= WebSocket.OPEN) {
    try {
      st.ws.close()
    } catch {
      // already closing
    }
  }
  st.ws = undefined
}
