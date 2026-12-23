// Server side of the rendezvous socket of a daemon-backed background session:
// the supervisor connects to it, and messages are exchanged as JSON lines.

import { unlink } from 'fs/promises'
import { createServer, type Server, type Socket } from 'net'
import { StringDecoder } from 'string_decoder'
import instances from '../ink/instances.js'
import { runCleanupFunctions } from '../utils/cleanupRegistry.js'
import { logForDebugging } from '../utils/debug.js'
import { enqueue } from '../utils/messageQueueManager.js'
import { sleep } from '../utils/sleep.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'

/** Longest line buffered before the connection is dropped. */
const MAX_LINE_LENGTH = 1048576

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
      if (buffer.length > MAX_LINE_LENGTH) {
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
    void Promise.race([runCleanupFunctions(), sleep(2000)]).finally(() => {
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(0)
    })
    return
  }
  if (message.type === 'repaint') {
    instances.get(process.stdout)?.forceRedraw()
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
