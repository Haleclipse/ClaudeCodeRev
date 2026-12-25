// Peer credentials of a control socket connection: which user is on the other
// end, asked of libc (Linux) or libSystem (macOS).

import type { Socket } from 'net'
import { logForDebugging } from '../utils/debug.js'
import { getPlatform } from '../utils/platform.js'

type Getsockopt = (
  fd: number,
  level: number,
  option: number,
  value: Uint8Array,
  length: Uint32Array,
) => number

type Getpeereid = (fd: number, uid: Uint32Array, gid: Uint32Array) => number

/** The uid of the peer of `socket`, or null when it cannot be told. */
export function getPeerUid(socket: Socket): number | null {
  const platform = getPlatform()
  if (platform === 'windows') return null
  const handle = (socket as unknown as { _handle?: { fd?: unknown } })._handle
  const fd = typeof handle?.fd === 'number' ? handle.fd : -1
  if (fd < 0) return null
  try {
    return platform === 'macos' ? getPeerUidMacos(fd) : getPeerUidLinux(fd)
  } catch (error) {
    logForDebugging(
      `[daemon] peer uid lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      { level: 'warn' },
    )
    return null
  }
}

/**
 * Why the peer may not use the control socket, or null when it may. Allowed
 * while the uid of this process or of the peer cannot be told.
 */
export function isPeerAllowed(
  socket: Socket,
  lookupPeerUid: (socket: Socket) => number | null = getPeerUid,
): string | null {
  const uid = process.getuid?.()
  if (uid == null) return null
  const peerUid = lookupPeerUid(socket)
  if (peerUid == null) return null
  if (peerUid === uid) return null
  const reason = `permission denied: connecting uid ${peerUid} != daemon uid ${uid} (retry without sudo, or as the daemon owner)`
  logForDebugging(`[daemon] rejecting control connection: ${reason}`, {
    level: 'error',
  })
  return reason
}

/** SO_PEERCRED fills `struct ucred { pid, uid, gid }`. */
function getPeerUidLinux(fd: number): number | null {
  if (getsockopt === undefined) {
    getsockopt =
      loadSymbols('libc.so.6', {
        getsockopt: {
          args: ['int', 'int', 'int', 'ptr', 'ptr'],
          returns: 'int',
        },
      })?.getsockopt ?? null
  }
  if (getsockopt == null) return null
  const credentials = new Uint8Array(12)
  const length = new Uint32Array([12])
  // Level SOL_SOCKET (1), option SO_PEERCRED (17)
  if (getsockopt(fd, 1, 17, credentials, length) !== 0) return null
  return new DataView(credentials.buffer).getUint32(4, true)
}

function getPeerUidMacos(fd: number): number | null {
  if (getpeereid === undefined) {
    getpeereid =
      loadSymbols('/usr/lib/libSystem.B.dylib', {
        getpeereid: { args: ['int', 'ptr', 'ptr'], returns: 'int' },
      })?.getpeereid ?? null
  }
  if (getpeereid == null) return null
  const uid = new Uint32Array(1)
  const gid = new Uint32Array(1)
  return getpeereid(fd, uid, gid) === 0 ? Number(uid[0]) : null
}

/** The symbols of a native library through bun:ffi, or null. */
function loadSymbols(
  library: string,
  declarations: Record<string, { args: string[]; returns: string }>,
): any {
  try {
    return require('bun:ffi').dlopen(library, declarations).symbols
  } catch (error) {
    logForDebugging(
      `[daemon] dlopen(${library}) failed: ${error instanceof Error ? error.message : String(error)}`,
      { level: 'warn' },
    )
    return null
  }
}

// Loaded on first use; null when the library cannot be loaded
let getsockopt: Getsockopt | null | undefined
let getpeereid: Getpeereid | null | undefined
