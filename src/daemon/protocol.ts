import { z } from 'zod/v4'
import { lazySchema } from '../utils/lazySchema.js'
import { MAX_PTY_DIMENSION } from './ptyProtocol.js'

/** Daemon protocol version, carried as `proto` in the records below. */
export const DAEMON_PROTOCOL_VERSION = 1

/** Oldest `proto` value the schemas below accept. */
export const MIN_DAEMON_PROTOCOL_VERSION = 1

export const SHORT_ID_RE = /^[a-f0-9]{8}$/

/** Terminal escape sequence for detaching an attached client. */
export const DAEMON_DETACH_SEQUENCE = '\x1B_cc-daemon-detach\x1B\\'
/** String terminator (ST) closing the detach message. */
export const DAEMON_DETACH_MSG_TERMINATOR = '\x1B\\'
/** Header of the message that may precede the detach sequence. */
export const DAEMON_DETACH_MSG_PREFIX = '\x1B_cc-detach-msg;'

/** The detach sequence, preceded by `message` when one is given. */
export function buildDetachSequence(message?: string): string {
  if (!message) return DAEMON_DETACH_SEQUENCE
  return (
    DAEMON_DETACH_MSG_PREFIX +
    message +
    DAEMON_DETACH_MSG_TERMINATOR +
    DAEMON_DETACH_SEQUENCE
  )
}

/** The message carried before the detach sequence in `data`, if any. */
export function extractDetachMessage(data: Buffer): string | undefined {
  const headerStart = data.indexOf(DAEMON_DETACH_MSG_PREFIX)
  if (headerStart < 0) return
  const messageStart = headerStart + DAEMON_DETACH_MSG_PREFIX.length
  const messageEnd = data.indexOf(DAEMON_DETACH_MSG_TERMINATOR, messageStart)
  if (messageEnd < 0) return
  return data.subarray(messageStart, messageEnd).toString('utf8')
}

/** A session dispatched to the daemon. */
export const dispatchSchema = lazySchema(() =>
  z.object({
    proto: z
      .number()
      .int()
      .min(MIN_DAEMON_PROTOCOL_VERSION)
      .max(DAEMON_PROTOCOL_VERSION),
    short: z.string().regex(SHORT_ID_RE),
    nonce: z.string().regex(SHORT_ID_RE).optional(),
    sessionId: z.string(),
    createdAt: z.number(),
    source: z.enum(['shell', 'slash', 'fleet', 'spare', 'respawn']),
    cwd: z.string(),
    launch: z.discriminatedUnion('mode', [
      z.object({
        mode: z.literal('prompt'),
        args: z.array(z.string()),
      }),
      z.object({
        mode: z.literal('resume'),
        sessionId: z.string(),
        fork: z.boolean(),
        flagArgs: z.array(z.string()),
      }),
      z.object({
        mode: z.literal('exec'),
        cmd: z.string(),
        args: z.array(z.string()),
      }),
    ]),
    env: z.record(z.string(), z.string()).default({}),
    reattachEnv: z.record(z.string(), z.string()).optional(),
    worktree: z
      .object({
        path: z.string(),
        ownershipToken: z.string(),
      })
      .optional(),
    isolation: z.enum(['none', 'worktree']).default('none'),
    respawnFlags: z.array(z.string()).default([]),
    /** Restarts for a session that stalled right after an attach. */
    attachStallRespawns: z.number().int().optional(),
    agent: z.string().optional(),
    routine: z.string().optional(),
    seed: z
      .object({
        intent: z.string(),
        name: z.string().optional(),
      })
      .optional(),
    cols: z.number().int().positive().max(MAX_PTY_DIMENSION).optional(),
    rows: z.number().int().positive().max(MAX_PTY_DIMENSION).optional(),
  }),
)

/** A detach message or attach error worth another attach. */
export const ATTACH_RETRY_RE = /ERESPAWNING|ESTARTING/
/** A detach message or attach error after which attaching is given up. */
export const ATTACH_GIVE_UP_RE = /ESTALLED|EUNVERIFIED/
/** Prefix of the detach message to a client a newer attach replaced. */
export const ATTACH_KICKED_PREFIX_RE = /^EKICKED:\s*/

/** A worker process of the daemon. */
export const workerRecordSchema = lazySchema(() =>
  z.object({
    pid: z.number(),
    procStart: z.string().optional(),
    sessionId: z.string(),
    rendezvousSock: z.string(),
    ptySock: z.string().optional(),
    messagingSock: z.string().optional(),
    cliVersion: z.string().optional(),
    startedAt: z.number(),
    attempt: z.number(),
    cwd: z.string(),
    worktreePath: z.string().optional(),
    dispatch: dispatchSchema(),
    /** The supervisor is restarting the worker for an upgrade. */
    pendingRespawn: z.literal('upgrade').optional(),
    /** DEC private modes the session has on. */
    decModes: z.array(z.number()).optional(),
  }),
)

/** The supervisor's roster of workers. */
export const rosterSchema = lazySchema(() =>
  z.object({
    proto: z
      .number()
      .int()
      .min(MIN_DAEMON_PROTOCOL_VERSION)
      .max(DAEMON_PROTOCOL_VERSION),
    supervisorPid: z.number(),
    updatedAt: z.number(),
    workers: z.record(z.string(), workerRecordSchema()),
  }),
)

/** Requests accepted on the control channel, discriminated by `op`. */
export const controlRequestSchema = lazySchema(() => {
  const short = z.string().regex(SHORT_ID_RE)
  const proto = z
    .number()
    .int()
    .min(MIN_DAEMON_PROTOCOL_VERSION)
    .max(DAEMON_PROTOCOL_VERSION)
  return z.discriminatedUnion('op', [
    z.object({
      proto,
      op: z.literal('ping'),
    }),
    z.object({
      proto,
      op: z.literal('nudge'),
    }),
    z.object({
      proto,
      op: z.literal('yield'),
    }),
    z.object({
      proto,
      op: z.literal('lease'),
      client: z
        .object({
          label: z.string(),
          cwd: z.string(),
          pid: z.number(),
        })
        .optional(),
    }),
    z.object({
      proto,
      op: z.literal('leases'),
    }),
    z.object({
      proto,
      op: z.literal('await-ack'),
      short,
      nonce: short.optional(),
      timeoutMs: z.number(),
    }),
    z.object({
      proto,
      op: z.literal('dispatch'),
      d: dispatchSchema(),
      timeoutMs: z.number(),
    }),
    z.object({
      proto,
      op: z.literal('list'),
    }),
    z.object({
      proto,
      op: z.literal('has'),
      short,
    }),
    z.object({
      proto,
      op: z.literal('kill'),
      short,
      signal: z.enum(['SIGTERM', 'SIGKILL']).optional(),
    }),
    z.object({
      proto,
      op: z.literal('reply'),
      short,
      text: z.string(),
    }),
    z.object({
      proto,
      op: z.literal('subscribe'),
      short,
      tail: z.number().optional(),
    }),
    z.object({
      proto,
      op: z.literal('attach'),
      short,
      cols: z.number().int().min(1).max(MAX_PTY_DIMENSION),
      rows: z.number().int().min(1).max(MAX_PTY_DIMENSION),
      attachId: z.string().optional(),
      // The terminal of the attaching client
      caps: z
        .object({
          terminal: z.string().nullable(),
          mux: z.enum(['tmux', 'screen', 'zellij']).nullable(),
          ssh: z.boolean(),
          wheelFlood: z.boolean().optional(),
          hyperlinks: z.boolean().optional(),
          progressReporting: z.boolean().optional(),
          wtSession: z.boolean().optional(),
          isVscodeTerm: z.boolean().optional(),
          browser: z.string().nullable().optional(),
          colorLevel: z
            .union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)])
            .optional(),
          editor: z.string().nullable().optional(),
        })
        .optional(),
      // The client keeps the last frame on screen while it reconnects
      holdingFrame: z.boolean().optional(),
    }),
    z.object({
      proto,
      op: z.literal('resize'),
      short,
      cols: z.number().int().min(1).max(MAX_PTY_DIMENSION),
      rows: z.number().int().min(1).max(MAX_PTY_DIMENSION),
      attachId: z.string().optional(),
    }),
    z.object({
      proto,
      op: z.literal('ensure-spare'),
      cwd: z.string(),
    }),
    z.object({
      proto,
      op: z.literal('permission-response'),
      short,
      requestId: z.string(),
      allow: z.boolean(),
    }),
    z.object({
      proto,
      op: z.literal('respawn-stale'),
      short,
    }),
    z.object({
      proto,
      op: z.literal('shutdown'),
      reapWorkers: z.boolean().optional(),
    }),
  ])
})

export type Dispatch = z.infer<ReturnType<typeof dispatchSchema>>
export type WorkerRecord = z.infer<ReturnType<typeof workerRecordSchema>>
export type Roster = z.infer<ReturnType<typeof rosterSchema>>
export type ControlRequest = z.infer<ReturnType<typeof controlRequestSchema>>

/** Who holds a lease on the daemon, or started it on demand. */
export type LeaseClient = { label: string; cwd: string; pid: number }
