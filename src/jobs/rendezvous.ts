// Server side of the rendezvous socket of a daemon-backed background session:
// the supervisor connects to it, and messages are exchanged as JSON lines.

import { unlink } from 'fs/promises'
import { createServer, type Server, type Socket } from 'net'
import { StringDecoder } from 'string_decoder'
import { type AttacherCaps, setAttacherCaps } from '../bootstrap/state.js'
import { getReplBridgeHandle } from '../bridge/replBridgeHandle.js'
import {
  getModeFromInput,
  getValueFromInput,
} from '../components/PromptInput/inputModes.js'
import { setChalkLevelForAttacher } from '../ink/colorize.js'
import instances from '../ink/instances.js'
import { CURSOR_HOME, ERASE_SCREEN } from '../ink/termio/csi.js'
import { runCleanupFunctions } from '../utils/cleanupRegistry.js'
import { logForDebugging } from '../utils/debug.js'
import { isENOENT } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import { enqueue } from '../utils/messageQueueManager.js'
import { sleep } from '../utils/sleep.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import { answerWithPeerReply } from './peerReplyAnswer.js'
import { readJobState, STARTING_DETAIL, writeJobState } from './state.js'

let server: Server | undefined
let client: Socket | undefined
let heartbeatTimer: ReturnType<typeof setInterval> | undefined
// Watches for a session that never gets past startup
let startupWedgeTimer: ReturnType<typeof setTimeout> | undefined
// Set once a turn has started
let startupWedgeDisarmed = false

const STARTUP_WEDGE_DETAIL = 'stuck on a startup dialog'
const STARTUP_WEDGE_NEEDS = 'open this session to continue setup'

/**
 * Listen on `CLAUDE_BG_RENDEZVOUS_SOCK`, removing it from the environment.
 * One client at a time: a new connection replaces the previous one.
 */
export async function startRendezvousServer(): Promise<void> {
  const socketPath = process.env.CLAUDE_BG_RENDEZVOUS_SOCK
  if (!socketPath || server) return
  delete process.env.CLAUDE_BG_RENDEZVOUS_SOCK
  await unlink(socketPath).catch(() => {})
  server = createServer(socket => {
    client?.destroy()
    client = socket
    settleRespawnedJob().catch(error => {
      if (!isENOENT(error)) logError(error)
    })
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      if (client === socket) client = undefined
    })
    let buffer = ''
    const decoder = new StringDecoder('utf8')
    socket.on('data', chunk => {
      buffer += decoder.write(chunk)
      let newline: number
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line) handleLine(line)
      }
      // A line past 1 MiB drops the connection
      if (buffer.length > 1048576) {
        buffer = ''
        socket.destroy()
      }
    })
  })
  server.on('error', error =>
    logForDebugging(`[bg-rv] server error: ${String(error)}`, {
      level: 'warn',
    }),
  )
  server.listen(socketPath)
  server.unref()
  // The supervisor reports a session that stops sending these as stalled
  heartbeatTimer = setInterval(() => sendRv({ type: 'heartbeat' }), 30000)
  heartbeatTimer.unref()
}

export function stopRendezvousServer(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = undefined
  }
  clearTimeout(startupWedgeTimer)
  startupWedgeTimer = undefined
  startupWedgeDisarmed = false
  client?.destroy()
  client = undefined
  server?.close()
  server = undefined
}

/** Send a message to the connected supervisor; false when there is none. */
export function sendRv(message: object): boolean {
  if (!client || client.destroyed) return false
  try {
    client.write(jsonStringify(message) + '\n')
    return true
  } catch {
    return false
  }
}

function handleLine(line: string): void {
  let parsed: unknown
  try {
    parsed = jsonParse(line)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== 'object') return
  // Messages carrying a role are the supervisor's greeting
  if ('role' in parsed) return
  const message = parsed as {
    type?: unknown
    text?: unknown
    caps?: unknown
  }
  if (message.type === 'shutdown') {
    sendRv({ type: 'shutting-down' })
    // Keep the Remote Control session for the next worker of this job
    const bridge = getReplBridgeHandle(),
      pending: Promise<unknown>[] = []
    if (bridge) {
      const sequence = bridge.getLastSequenceNum()
      bridge.teardown({ skipArchive: true }).catch(() => {})
      const jobDir = process.env.CLAUDE_JOB_DIR
      if (jobDir && sequence > 0) {
        pending.push(saveBridgeSequence(jobDir, sequence).catch(() => {}))
      }
    }
    pending.push(runCleanupFunctions())
    void Promise.race([Promise.all(pending), sleep(5000)]).finally(() => {
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(0)
    })
    return
  }
  if (message.type === 'repaint') {
    if (!instances.get(process.stdout)?.forceRedraw()) {
      process.stdout.write(
        ERASE_SCREEN +
          CURSOR_HOME +
          "\n  \x1B[2mSession can't redraw right now — Ctrl+Z to detach\x1B[0m\n",
      )
    }
    sendRv({ type: 'repaint-done' })
    return
  }
  // The terminal of the client now attached to this session, or null
  if (message.type === 'attacher-caps') {
    setAttacherCaps(message.caps as AttacherCaps | null)
    setChalkLevelForAttacher((message.caps as AttacherCaps | null)?.colorLevel)
    return
  }
  if (message.type === 'reply' && typeof message.text === 'string') {
    // A pending question takes the reply as its answer
    if (answerWithPeerReply(message.text)) {
      logForDebugging(
        `[bg-rv] peer reply answered question: ${message.text.slice(0, 80)}`,
      )
      return
    }
    // Otherwise it is queued like typed input
    const mode = getModeFromInput(message.text)
    enqueue({
      mode,
      value: getValueFromInput(message.text),
      priority: 'next',
    })
    logForDebugging(`[bg-rv] enqueued reply: ${message.text.slice(0, 80)}`)
  }
}

/**
 * In a background job, once this process's Ink instance is up, a record still
 * shown as starting, resuming, adopted or crashed, and not blocked, is set to
 * running and idle. A record still working with the detail
 * it was created with arms the startup watchdog.
 */
async function settleRespawnedJob(): Promise<void> {
  const jobDir = process.env.CLAUDE_JOB_DIR
  if (!jobDir) return
  const connection = client
  // Give up after 30 s, or when another client has connected
  for (let attempt = 0; !instances.has(process.stdout); attempt++) {
    if (attempt >= 60 || client !== connection) return
    await sleep(500)
  }
  const record = await readJobState(jobDir)
  if (!record) return
  if (record.state === 'working' && record.detail === STARTING_DETAIL) {
    armStartupWedgeWatchdog(jobDir)
  }
  if (
    record.state !== 'starting' &&
    record.state !== 'resuming' &&
    record.state !== 'adopted' &&
    record.state !== 'crashed'
  )
    return
  if (record.tempo === 'blocked') return
  await writeJobState(jobDir, {
    ...record,
    state: 'running',
    tempo: 'idle',
    updatedAt: new Date().toISOString(),
  })
  sendRv({ type: 'state', patch: { state: 'running', tempo: 'idle' } })
}

/**
 * (Re)start the watchdog, which fires after `CLAUDE_BG_STARTUP_WEDGE_MS`, by
 * default 45 seconds, unless a turn has started.
 */
function armStartupWedgeWatchdog(jobDir: string): void {
  if (startupWedgeDisarmed) return
  clearTimeout(startupWedgeTimer)
  const timeoutMs = Number(process.env.CLAUDE_BG_STARTUP_WEDGE_MS) || 45000
  startupWedgeTimer = setTimeout(markStartupWedged, timeoutMs, jobDir)
  startupWedgeTimer.unref()
}

/** Turn the watchdog off; does nothing unless the server is running. */
export function disarmStartupWedgeWatchdog(): void {
  if (server === undefined) return
  startupWedgeDisarmed = true
  clearTimeout(startupWedgeTimer)
  startupWedgeTimer = undefined
}

/**
 * Mark the job as blocked on a startup dialog now, unless it is already blocked
 * or the watchdog is off. `suffix` is added to the detail in parentheses.
 */
export async function markStartupDialogBlocked(
  suffix?: string,
): Promise<void> {
  const jobDir = process.env.CLAUDE_JOB_DIR
  if (!jobDir || startupWedgeDisarmed) return
  const record = await readJobState(jobDir)
  if (!record || record.tempo === 'blocked') return
  const detail = suffix
    ? `${STARTUP_WEDGE_DETAIL} (${suffix})`
    : STARTUP_WEDGE_DETAIL
  await writeJobState(jobDir, {
    ...record,
    tempo: 'blocked',
    detail,
    needs: STARTUP_WEDGE_NEEDS,
    updatedAt: new Date().toISOString(),
  })
  sendRv({
    type: 'state',
    patch: { tempo: 'blocked', detail, needs: STARTUP_WEDGE_NEEDS },
  })
}

/**
 * Mark a job that is still working with the detail it was created with as
 * blocked on a startup dialog, unless it is already blocked.
 */
function markStartupWedged(jobDir: string): void {
  readJobState(jobDir)
    .then(async record => {
      if (
        startupWedgeDisarmed ||
        record?.state !== 'working' ||
        record.detail !== STARTING_DETAIL ||
        record.tempo === 'blocked'
      )
        return
      await writeJobState(jobDir, {
        ...record,
        tempo: 'blocked',
        detail: STARTUP_WEDGE_DETAIL,
        needs: STARTUP_WEDGE_NEEDS,
        updatedAt: new Date().toISOString(),
      })
      sendRv({
        type: 'state',
        patch: {
          tempo: 'blocked',
          detail: STARTUP_WEDGE_DETAIL,
          needs: STARTUP_WEDGE_NEEDS,
        },
      })
    })
    .catch(error => {
      if (!isENOENT(error)) logError(error)
    })
}

async function saveBridgeSequence(
  jobDir: string,
  sequence: number,
): Promise<void> {
  const record = await readJobState(jobDir)
  if (!record || record.bridgeSessionSeq === sequence) return
  await writeJobState(jobDir, {
    ...record,
    bridgeSessionSeq: sequence,
    updatedAt: new Date().toISOString(),
  })
}
