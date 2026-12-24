// Server side of the rendezvous socket of a daemon-backed background session:
// the supervisor connects to it, and messages are exchanged as JSON lines.

import { unlink } from 'fs/promises'
import { createServer, type Server, type Socket } from 'net'
import { StringDecoder } from 'string_decoder'
import { getReplBridgeHandle } from '../bridge/replBridgeHandle.js'
import instances from '../ink/instances.js'
import { CURSOR_HOME, ERASE_SCREEN } from '../ink/termio/csi.js'
import { runCleanupFunctions } from '../utils/cleanupRegistry.js'
import { logForDebugging } from '../utils/debug.js'
import { enqueue } from '../utils/messageQueueManager.js'
import { sleep } from '../utils/sleep.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import { readJobState, writeJobState } from './state.js'

let server: Server | undefined
let client: Socket | undefined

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
}

export function stopRendezvousServer(): void {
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
  const message = parsed as { type?: unknown; text?: unknown }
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
          "\n  \x1B[2mSession can't redraw right now — Ctrl+B then d to detach\x1B[0m\n",
      )
    }
    return
  }
  if (message.type === 'reply' && typeof message.text === 'string') {
    enqueue({
      mode: 'prompt',
      value: message.text,
      priority: 'next',
      origin: { kind: 'peer', from: 'bg-rendezvous' },
      skipSlashCommands: true,
      isMeta: true,
    })
    logForDebugging(`[bg-rv] enqueued reply: ${message.text.slice(0, 80)}`)
  }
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
