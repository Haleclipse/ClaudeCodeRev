// Client side of the sessions on this machine: reads the PID files under
// `<config home>/sessions` and writes to their messaging sockets.

import { readdir, readFile, unlink } from 'fs/promises'
import { connect } from 'net'
import { join } from 'path'
import { CROSS_SESSION_MESSAGE_TAG } from '../constants/xml.js'
import type { SessionKind } from './concurrentSessions.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { isProcessRunning, isSameProcessAsync } from './genericProcessUtils.js'
import { getPlatform } from './platform.js'
import { jsonParse, jsonStringify } from './slowOperations.js'

/** A session as recorded in its PID file. */
type SessionRecord = {
  sock: string
  cwd: string
  startedAt: number
  procStart?: string
  name?: string
  kind?: SessionKind
  sessionId?: string
  /** Job directory name of a background session. */
  jobId?: string
  bridgeSessionId?: string
  logPath?: string
  status?: SessionStatus
  waitingFor?: string
  updatedAt?: number
  entrypoint?: string
  agent?: string
  state?: string
  detail?: string
  tempo?: 'active' | 'idle' | 'blocked'
  needs?: string
  peerProtocol?: number
  tmux?: string
  pid: number
  file: string
}

export type LiveSession = Omit<SessionRecord, 'file'>

type SessionStatus = 'busy' | 'shell' | 'idle' | 'waiting'

const SESSION_KINDS: SessionKind[] = [
  'interactive',
  'bg',
  'daemon',
  'daemon-worker',
]

function parseSessionKind(kind: unknown): SessionKind | undefined {
  return SESSION_KINDS.includes(kind as SessionKind)
    ? (kind as SessionKind)
    : undefined
}

const SESSION_STATUSES: SessionStatus[] = ['busy', 'shell', 'idle', 'waiting']

function parseSessionStatus(status: unknown): SessionStatus | undefined {
  return SESSION_STATUSES.includes(status as SessionStatus)
    ? (status as SessionStatus)
    : undefined
}

/** Send `text` to another session as a user message. */
export function sendToUdsSocket(
  socketPath: string,
  text: string,
  fromName?: string,
): Promise<void> {
  const from = undefined
  const fromAttribute = buildCrossSessionAttrs(from, fromName)
  const content = `<${CROSS_SESSION_MESSAGE_TAG}${fromAttribute}>\n${text}\n</${CROSS_SESSION_MESSAGE_TAG}>`
  logForDebugging(`[uds-client] Sending ${text.length} chars to ${socketPath}`)
  return writeToUdsSocket(socketPath, {
    type: 'user',
    message: { role: 'user', content },
    priority: 'next',
    from,
  })
}

export function sendControlToUdsSocket(
  socketPath: string,
  control: { action: string; [field: string]: unknown },
): Promise<void> {
  logForDebugging(
    `[uds-client] Sending control:${control.action} to ${socketPath}`,
  )
  return writeToUdsSocket(socketPath, { type: 'control', ...control })
}

/**
 * The `from` and `from-name` attributes of a cross-session message tag, each
 * omitted when empty. Quotes, line breaks and angle brackets are removed from
 * the name.
 */
export function buildCrossSessionAttrs(
  from: string | undefined,
  fromName: string | undefined,
): string {
  const attrs: string[] = []
  if (from) attrs.push(`from="${from}"`)
  const name = fromName?.replace(/["\n\r<>]/g, '').trim()
  if (name) attrs.push(`from-name="${name}"`)
  return attrs.length > 0 ? ` ${attrs.join(' ')}` : ''
}

/** Write one JSON line to the socket and close the writing side. */
function writeToUdsSocket(socketPath: string, message: object): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ path: socketPath })
    let failed = false
    socket.setTimeout(5000, () => {
      failed = true
      socket.destroy()
      reject(new Error(`Timed out sending to ${socketPath}`))
    })
    socket.on('error', error => {
      failed = true
      reject(error)
    })
    socket.on('connect', () => {
      socket.end(jsonStringify(message) + '\n')
    })
    socket.on('close', () => {
      if (!failed) logForDebugging(`[uds-client] Sent to ${socketPath}`)
      resolve()
    })
  })
}

/** Whether something accepts connections on the socket within 250ms. */
function canConnect(socketPath: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ path: socketPath })
    const finish = (alive: boolean) => {
      socket.destroy()
      resolve(alive)
    }
    socket.on('connect', () => finish(true))
    socket.on('error', () => finish(false))
    socket.setTimeout(250, () => finish(false))
  })
}

/** The PID files that can be read and parsed. */
async function readSessionRecords(): Promise<SessionRecord[]> {
  const sessionsDir = join(getClaudeConfigHomeDir(), 'sessions')
  let files: string[]
  try {
    files = await readdir(sessionsDir)
  } catch {
    return []
  }
  const records = await Promise.all(
      files
        .filter(file => /^\d+\.json$/.test(file))
        .map(async (file): Promise<SessionRecord | null> => {
          try {
            const pid = parseInt(file.replace(/\.json$/, ''), 10)
            if (isNaN(pid)) return null
            const path = join(sessionsDir, file)
            const raw = await readFile(path, 'utf8')
            const data = jsonParse(raw)
            return {
              sock: data.messagingSocketPath ?? '',
              cwd: data.cwd ?? '?',
              startedAt: data.startedAt ?? 0,
              procStart:
                typeof data.procStart === 'string' ? data.procStart : undefined,
              name: data.name,
              kind: parseSessionKind(data.kind),
              sessionId: data.sessionId,
              jobId: typeof data.jobId === 'string' ? data.jobId : undefined,
              bridgeSessionId:
                typeof data.bridgeSessionId === 'string'
                  ? data.bridgeSessionId
                  : undefined,
              logPath: data.logPath,
              status: parseSessionStatus(data.status),
              waitingFor:
                typeof data.waitingFor === 'string'
                  ? data.waitingFor
                  : undefined,
              updatedAt:
                typeof data.updatedAt === 'number' ? data.updatedAt : undefined,
              entrypoint:
                typeof data.entrypoint === 'string'
                  ? data.entrypoint
                  : undefined,
              agent: typeof data.agent === 'string' ? data.agent : undefined,
              state: typeof data.state === 'string' ? data.state : undefined,
              detail: typeof data.detail === 'string' ? data.detail : undefined,
              tempo:
                data.tempo === 'active' ||
                data.tempo === 'idle' ||
                data.tempo === 'blocked'
                  ? data.tempo
                  : undefined,
              needs: typeof data.needs === 'string' ? data.needs : undefined,
              peerProtocol:
                typeof data.peerProtocol === 'number'
                  ? data.peerProtocol
                  : undefined,
              tmux: typeof data.tmux === 'string' ? data.tmux : undefined,
              pid,
              file: path,
            }
          } catch {
            return null
          }
        }),
  )
  return records.filter(record => record !== null)
}

/**
 * Sessions whose process is running with the recorded start time. Outside WSL,
 * the PID file of a process that is gone is deleted.
 */
export async function listAllLiveSessions(): Promise<LiveSession[]> {
  const records = await readSessionRecords()
  const running = records.map(record => isProcessRunning(record.pid))
  const live = await Promise.all(
    records.map(
      (record, i) =>
        running[i] && isSameProcessAsync(record.pid, record.procStart),
    ),
  )
  const removeDead = getPlatform() !== 'wsl'
  const sessions: LiveSession[] = []
  for (let i = 0; i < records.length; i++) {
    const { file, ...session } = records[i]!
    if (live[i]) sessions.push(session)
    else if (removeDead && !running[i]) void unlink(file).catch(() => {})
  }
  return sessions
}

/** Sessions that accept connections on their messaging socket. */
export async function listLivePeerSessions(): Promise<LiveSession[]> {
  const records = await readSessionRecords()
  const peers = records.filter(
    record => record.sock && record.sock !== undefined,
  )
  const connectable = await Promise.all(
    peers.map(peer => canConnect(peer.sock)),
  )
  const removeDead = getPlatform() !== 'wsl'
  const sessions: LiveSession[] = []
  for (let i = 0; i < peers.length; i++) {
    const { file, ...session } = peers[i]!
    if (connectable[i]) sessions.push(session)
    else if (removeDead && !isProcessRunning(session.pid)) {
      void unlink(file).catch(() => {})
    }
  }
  return sessions
}
