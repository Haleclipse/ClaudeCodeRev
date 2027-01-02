// The process behind `--bg-pty-host <sock> <cols> <rows> -- <file> [args…]`:
// runs a background session in a Bun.Terminal and serves it on a unix socket.
import {
  createWriteStream,
  mkdirSync,
  writeFileSync,
  type WriteStream,
} from 'fs'
import { unlink } from 'fs/promises'
import { createServer, type Socket } from 'net'
import { getPriority, setPriority } from 'os'
import { dirname } from 'path'
import { getPlatform } from '../utils/platform.js'
import { sleep } from '../utils/sleep.js'
import { disclaimTccResponsibility } from './disclaimTcc.js'
import { getPtyErrorPath } from './paths.js'
import {
  createFrameDecoder,
  encodeControlFrame,
  encodeDataFrame,
  FRAME_KIND_CTRL,
  FRAME_KIND_DATA,
  MAX_PTY_DIMENSION,
  PTY_RING_BYTES,
  type PtyControlMessage,
} from './ptyProtocol.js'

/** A client with more unsent bytes than this is disconnected. */
const CLIENT_BACKLOG_LIMIT_BYTES = 1048576

export async function runPtyHost(argv: string[]): Promise<void> {
  const separator = argv.indexOf('--')
  // The host of a spare keeps its TCC responsibility
  if (!argv.includes('--bg-spare', separator + 1)) disclaimTccResponsibility()
  if (separator < 3 || separator === argv.length - 1) {
    return failPtyHost(
      undefined,
      'bad argv: --bg-pty-host <sock> <cols> <rows> -- <file> [args...]',
    )
  }
  const sock = argv[0]!
  process.on('uncaughtException', error =>
    failPtyHost(sock, `uncaught: ${error?.stack ?? String(error)}`),
  )
  process.on('unhandledRejection', (reason: any) =>
    failPtyHost(sock, `unhandledRejection: ${reason?.stack ?? String(reason)}`),
  )
  const cols = Number(argv[1]) || 200
  const rows = Number(argv[2]) || 50
  const file = argv[separator + 1]!
  const args = argv.slice(separator + 2)
  // Set for an exec job; the command does not inherit it
  const isExecHost = process.env.CLAUDE_PTY_HOST_EXEC === '1'
  delete process.env.CLAUDE_PTY_HOST_EXEC
  if (getPlatform() !== 'windows') {
    try {
      setPriority(0, Math.min(getPriority(0) + 5, 19))
    } catch {}
  }

  const ring = createRing(PTY_RING_BYTES)
  const clients = new Set<Socket>()
  let exited = false
  // Output since the flag was last cleared
  let sawOutput = false
  // The signal this process is sending to its own process group
  let selfSignal: NodeJS.Signals | null = null
  const recorder = createRecorder(process.env.CLAUDE_PTY_RECORD, cols, rows)

  function broadcast(frame: Buffer): void {
    for (const client of clients) {
      if (client.destroyed) {
        clients.delete(client)
        continue
      }
      if (client.writableLength > CLIENT_BACKLOG_LIMIT_BYTES) {
        client.destroy()
        clients.delete(client)
        continue
      }
      client.write(frame)
    }
  }

  let terminal: Bun.Terminal
  let child: Bun.Subprocess
  try {
    terminal = new Bun.Terminal({
      cols,
      rows,
      data(_terminal, data) {
        sawOutput = true
        const chunk = Buffer.from(data)
        ring.push(chunk)
        recorder?.write(chunk)
        if (clients.size) broadcast(encodeDataFrame(chunk))
      },
    })
    child = Bun.spawn([file, ...args], {
      cwd: process.cwd(),
      env: { ...process.env, TERM: 'xterm-256color' },
      terminal,
      windowsHide: true,
      detached: false,
    })
  } catch (error) {
    failPtyHost(sock, `spawn failed: ${String(error)}`)
  }

  function send(client: Socket, frame: Buffer): void {
    if (!client.destroyed) client.write(frame)
  }

  function handleControl(message: PtyControlMessage): void {
    switch (message.t) {
      case 'resize': {
        const width = Number(message.cols)
        const height = Number(message.rows)
        if (
          width > 0 &&
          width <= MAX_PTY_DIMENSION &&
          height > 0 &&
          height <= MAX_PTY_DIMENSION &&
          !exited
        ) {
          terminal.resize(width, height)
          if (getPlatform() !== 'windows') {
            try {
              process.kill(-process.pid, 'SIGWINCH')
            } catch {}
          }
        }
        return
      }
      case 'kill': {
        const signal = message.sig === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM'
        try {
          child.kill(signal)
        } catch {}
        // A child still running 5s after SIGTERM is killed
        if (signal === 'SIGTERM') {
          setTimeout(() => {
            if (!exited) {
              try {
                child.kill('SIGKILL')
              } catch {}
            }
          }, 5000).unref()
        }
        return
      }
      default:
        return
    }
  }

  await unlink(sock).catch(() => {})
  const server = createServer(client => {
    client.on('error', () => client.destroy())
    client.once('close', () => clients.delete(client))
    send(
      client,
      encodeControlFrame({
        t: 'hello',
        replPid: child.pid,
        version: MACRO.VERSION,
      }),
    )
    for (const chunk of ring.chunks) send(client, encodeDataFrame(chunk))
    send(client, encodeControlFrame({ t: 'live' }))
    clients.add(client)
    if (exited) {
      send(
        client,
        encodeControlFrame({ t: 'exit', code: exitCode, signal: exitSignal }),
      )
      client.end()
      return
    }
    const decode = createFrameDecoder(
      frame => {
        if (frame.kind === FRAME_KIND_DATA) {
          if (!exited) {
            terminal.write(frame.payload)
            // Ctrl+C and Ctrl+\ signal the whole process group of an exec job
            if (isExecHost && getPlatform() !== 'windows') {
              const signal = frame.payload.includes(3)
                ? 'SIGINT'
                : frame.payload.includes(28)
                  ? 'SIGQUIT'
                  : null
              if (signal) {
                selfSignal = signal
                try {
                  process.kill(-process.pid, signal)
                } catch {}
                setImmediate(() => {
                  selfSignal = null
                })
              }
            }
          }
        } else if (frame.kind === FRAME_KIND_CTRL) {
          handleControl(frame.ctrl)
        }
      },
      () => client.destroy(),
    )
    client.on('data', decode)
  })
  server.on('error', error => {
    try {
      child.kill('SIGTERM')
    } catch {}
    failPtyHost(sock, `server error: ${String(error)}`)
  })
  server.listen(sock)
  server.unref()
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (selfSignal === signal) return
      try {
        child.kill(signal === 'SIGHUP' ? 'SIGTERM' : signal)
      } catch {}
    })
  }
  if (isExecHost && getPlatform() !== 'windows') {
    process.on('SIGQUIT', () => {
      if (selfSignal === 'SIGQUIT') return
      try {
        child.kill('SIGQUIT')
      } catch {}
    })
  }

  let exitCode = 0
  exitCode = await child.exited
  // Give the terminal up to 100ms to deliver what is left
  for (let round = 0; round < 20; round++) {
    sawOutput = false
    await sleep(5)
    if (!sawOutput) break
  }
  const exitSignal = child.signalCode ?? undefined
  exited = true
  terminal.close()
  recorder?.close()
  // What the command of an exec job left running is hung up
  if (isExecHost && getPlatform() !== 'windows') {
    selfSignal = 'SIGHUP'
    try {
      process.kill(-process.pid, 'SIGHUP')
    } catch {}
  }
  broadcast(
    encodeControlFrame({ t: 'exit', code: exitCode, signal: exitSignal }),
  )
  // With nobody attached, wait a while for the first connection
  if (clients.size === 0) {
    await Promise.race([
      new Promise<void>(resolve => server.once('connection', () => resolve())),
      sleep(5000),
    ])
  }
  for (const client of clients) client.end()
  await Promise.race([
    new Promise<void>(resolve => server.close(() => resolve())),
    sleep(2000, undefined, { unref: true }),
  ])
  if (getPlatform() !== 'windows') await unlink(sock).catch(() => {})
  process.exit(exitCode)
}

/**
 * Keeps the newest chunks of output up to `limit` bytes. Dropping old chunks
 * also skips up to three UTF-8 continuation bytes at the new head, so a
 * replay starts on a character boundary.
 */
export function createRing(limit: number): {
  readonly chunks: Buffer[]
  push(chunk: Buffer): void
} {
  let chunks: Buffer[] = []
  let head = 0
  let size = 0

  function compact(): void {
    if (head > 0) {
      chunks = chunks.slice(head)
      head = 0
    }
  }

  return {
    get chunks() {
      compact()
      return chunks
    },
    push(chunk) {
      chunks.push(chunk)
      size += chunk.length
      while (size > limit && chunks.length - head > 1) {
        size -= chunks[head++]!.length
        for (let skipped = 0; skipped < 3; ) {
          const first = chunks[head]!
          let count = 0
          while (
            skipped + count < 3 &&
            count < first.length &&
            (first[count]! & 192) === 128
          ) {
            count++
          }
          if (count > 0) {
            chunks[head] = first.subarray(count)
            size -= count
            skipped += count
          }
          if (chunks[head]!.length > 0 || chunks.length - head === 1) break
          head++
        }
      }
      if (head >= chunks.length - head) compact()
    },
  }
}

// CLAUDE_PTY_RECORD: a binary recording of the pty output. u32 cols and u32
// rows, then per chunk u32 microseconds since start, u32 length, bytes.
function createRecorder(
  path: string | undefined,
  cols: number,
  rows: number,
) {
  if (!path) return
  const startedAt = process.hrtime.bigint()
  let stream: WriteStream | undefined
  try {
    stream = createWriteStream(path, { flags: 'w' })
  } catch {
    return
  }
  stream.on('error', () => {
    stream?.destroy()
    stream = undefined
  })
  const header = Buffer.allocUnsafe(8)
  header.writeUInt32BE(cols, 0)
  header.writeUInt32BE(rows, 4)
  stream.write(header)
  return {
    write(chunk: Buffer) {
      if (!stream) return
      const record = Buffer.allocUnsafe(8 + chunk.length)
      const elapsed = Number((process.hrtime.bigint() - startedAt) / 1000n)
      record.writeUInt32BE(elapsed >>> 0, 0)
      record.writeUInt32BE(chunk.length, 4)
      chunk.copy(record, 8)
      stream.write(record)
    },
    close() {
      stream?.end()
    },
  }
}

/** Leaves the message in the error file for the supervisor, then exits. */
function failPtyHost(sock: string | undefined, message: string): never {
  if (sock) {
    try {
      const errorPath = getPtyErrorPath(sock)
      mkdirSync(dirname(errorPath), { recursive: true })
      writeFileSync(errorPath, `${new Date().toISOString()} ${message}\n`)
    } catch {}
  }
  process.exit(1)
}
