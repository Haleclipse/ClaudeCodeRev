// The kinds of daemon workers and the `--daemon-worker <kind>` entry point.

/* eslint-disable custom-rules/no-process-exit */

import { z } from 'zod/v4'
import { isDaemonWorkerRegistryEnabled } from '../cli/fleetGate.js'
import { errorMessage } from '../utils/errors.js'
import { lazySchema } from '../utils/lazySchema.js'
import { getPlatform } from '../utils/platform.js'
import { sleep } from '../utils/sleep.js'
import { jsonParse } from '../utils/slowOperations.js'
import { createWorkerAuthClient, type WorkerAuthClient } from './authManager.js'
import { EXIT_CODE_TRANSIENT } from './exitCodes.js'
// Side-effect import; no visible usage.
import './workers/assistant.js'
import {
  remoteControlEntrySchema,
  runRemoteControlWorker,
} from './workers/remoteControl.js'
import {
  runScheduledWorker,
  scheduledSectionSchema,
} from './workers/scheduled.js'

/** The body of a worker kind; `config` has passed the kind's schema. */
export type DaemonWorkerRun = (
  config: unknown,
  signal: AbortSignal,
  log: (line: string) => void,
  auth: WorkerAuthClient,
) => Promise<void>

export const heartbeatWorkerSchema = lazySchema(() =>
  z
    .object({
      intervalSeconds: z.number().positive().default(30),
    })
    .strict(),
)

export const WORKER_KINDS = {
  heartbeat: {
    schema: heartbeatWorkerSchema,
    run: runHeartbeatWorker as DaemonWorkerRun,
    needsOAuth: false,
  },
  scheduled: {
    schema: scheduledSectionSchema,
    run: runScheduledWorker,
    needsOAuth: true,
  },
  // Gated; contents not visible.
  ...{},
  remoteControl: {
    schema: remoteControlEntrySchema,
    run: runRemoteControlWorker,
    needsOAuth: true,
  },
}

export type WorkerKind = keyof typeof WORKER_KINDS

async function runHeartbeatWorker(
  config: unknown,
  signal: AbortSignal,
  log: (line: string) => void,
  _auth: WorkerAuthClient,
): Promise<void> {
  const { intervalSeconds } = heartbeatWorkerSchema().parse(config)
  log(`heartbeat worker started (interval=${intervalSeconds}s)`)
  while (!signal.aborted) {
    await sleep(intervalSeconds * 1000, signal)
    if (!signal.aborted) log('heartbeat')
  }
}

export function isShutdownSentinel(message: unknown): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === 'shutdown'
  )
}

/** Abort on SIGTERM, SIGINT or a `shutdown` message over IPC. */
export function registerShutdownHandlers(
  proc: NodeJS.Process,
  controller: AbortController,
): void {
  const abort = () => controller.abort()
  proc.on('SIGTERM', abort)
  proc.on('SIGINT', abort)
  proc.on('message', message => {
    if (isShutdownSentinel(message)) controller.abort()
  })
}

/**
 * Run a worker of the given kind with the configuration read from stdin as
 * `{config, initialAccessToken}`. Exits 2 on bad input or on a kind other than
 * the heartbeat without the worker registry, and with the temporary failure
 * code when the run fails with HTTP 429.
 */
export async function runDaemonWorker(kind?: string): Promise<void> {
  if (!kind || !(kind in WORKER_KINDS)) {
    process.stderr.write(`unknown worker kind: ${kind}\n`)
    process.exit(2)
  }
  if (kind !== 'heartbeat' && !isDaemonWorkerRegistryEnabled()) {
    process.stderr.write(`worker kind '${kind}' is not available.\n`)
    process.exit(2)
  }
  const worker = WORKER_KINDS[kind as WorkerKind]
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  let input: { config?: unknown; initialAccessToken?: string }
  try {
    input = jsonParse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    process.stderr.write(
      `invalid config JSON on stdin: ${errorMessage(error)}\n`,
    )
    process.exit(2)
  }
  const parsed = worker.schema().safeParse(input.config)
  if (!parsed.success) {
    process.stderr.write(`config validation failed: ${parsed.error.message}\n`)
    process.exit(2)
  }
  const controller = new AbortController()
  registerShutdownHandlers(process, controller)
  startParentWatchdog(controller)
  const auth = createWorkerAuthClient(input.initialAccessToken)
  try {
    await worker.run(
      parsed.data,
      controller.signal,
      line => process.stdout.write(line + '\n'),
      auth,
    )
  } catch (error) {
    if (httpStatusOf(error) === 429) {
      process.stdout.write(`rate limited (429): ${errorMessage(error)}\n`)
      process.exit(EXIT_CODE_TRANSIENT)
    }
    throw error
  }
}

/** The HTTP status of an error or of one of its causes (8 levels deep). */
export function httpStatusOf(error: unknown): number | undefined {
  let current: any = error
  for (let depth = 0; current != null && depth < 8; depth++) {
    const status = current.status
    if (typeof status === 'number') return status
    const responseStatus = current.response?.status
    if (typeof responseStatus === 'number') return responseStatus
    current = current.cause
  }
  return
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const PARENT_CHECK_INTERVAL_MS = 30000

/**
 * Abort and exit once the supervisor that spawned this worker is gone. Does
 * nothing when there is no parent to watch (ppid 1 or less).
 */
export function startParentWatchdog(
  controller: AbortController,
  overrides?: {
    ppid?: () => number
    isAlive?: (pid: number) => boolean
    log?: (line: string) => void
    onGone?: () => void
    intervalMs?: number
    exitGraceMs?: number
  },
): ReturnType<typeof setInterval> | undefined {
  const options = {
    ppid: () => process.ppid,
    isAlive: isProcessAlive,
    log: (line: string) => process.stdout.write(line + '\n'),
    onGone: () => process.exit(0),
    intervalMs: PARENT_CHECK_INTERVAL_MS,
    exitGraceMs: 2000,
    ...overrides,
  }
  const parentPid = options.ppid()
  if (parentPid <= 1) return
  let done = false
  const timer = setInterval(() => {
    if (done) return
    // Outside Windows a changed ppid means the parent exited
    const parentGone =
      !options.isAlive(parentPid) ||
      (getPlatform() !== 'windows' && options.ppid() !== parentPid)
    if (!parentGone) return
    done = true
    clearInterval(timer)
    options.log('parent supervisor gone — exiting')
    controller.abort()
    setTimeout(options.onGone, options.exitGraceMs).unref()
  }, options.intervalMs)
  timer.unref()
  return timer
}
