// Background sessions: `claude --bg` and the dispatch chain behind it, shared
// with /background, left-arrow on an empty prompt and the agents view.
import chalk from 'chalk'
import { randomUUID } from 'crypto'
import { mkdir, rm } from 'fs/promises'
import { sendControlRequest } from '../daemon/link.js'
import { DAEMON_PROTOCOL_VERSION, type Dispatch } from '../daemon/protocol.js'
import { createJobRecord, getJobDir, readJobState, writeJobState } from '../jobs/state.js'
import type { Routine } from '../routines/loadRoutines.js'
import { formatTriggers } from '../routines/triggers.js'
import { getAgentDefinitionsWithOverrides } from '../tools/AgentTool/loadAgentsDir.js'
import { eagerParseCliFlag } from '../utils/cliArgs.js'
import { getCwd } from '../utils/cwd.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import { dispatchBgSession, type DispatchFailureReason } from './bgDispatch.js'
import { daemonHint } from './fleetGate.js'

const BG_FLAGS = ['--bg', '--background']

type BgWorktree = {
  path: string
  branch?: string
  hookBased?: boolean
  originCwd?: string
}

/** What a caller already knows about the session being dispatched. */
export type BgSpawnExtra = {
  intent?: string
  name?: string
  detail?: string
  worktree?: BgWorktree
}

export type BgSpawnResult =
  | { ok: true; short: string; sessionId: string }
  | { ok: false; error: string }

/** Create the job record of an interactive session before backgrounding it. */
export async function preSeedReplBgJob(
  sessionId: string,
  seed: BgSpawnExtra & { cwd: string },
): Promise<{ short: string; jobDir: string }> {
  const short = sessionId.slice(0, 8)
  const jobDir = getJobDir(short)
  await mkdir(jobDir, { recursive: true })
  const intent = seed.intent ?? ''
  const idle = intent === '' && !seed.detail
  await writeJobState(
    jobDir,
    createJobRecord({
      template: { name: 'bg', description: '' },
      intent,
      name: seed.name,
      detail:
        seed.detail ?? (idle ? '(idle — attach to send a prompt)' : undefined),
      tempo: idle ? 'idle' : undefined,
      sessionId,
      cwd: seed.cwd,
      worktreePath: seed.worktree?.path,
      worktreeBranch: seed.worktree?.branch,
      worktreeHookBased: seed.worktree?.hookBased,
      originCwd: seed.worktree?.originCwd,
    }),
  )
  return { short, jobDir }
}

/** Start a background session running `claude <argv>`. */
export async function spawnBgSession(
  argv: string[],
  sessionId?: string,
  source: 'shell' | 'fleet' | 'repl' = 'shell',
  cwd?: string,
  extra?: BgSpawnExtra,
): Promise<BgSpawnResult> {
  const id = sessionId ?? randomUUID()
  const short = id.slice(0, 8)
  const jobDir = getJobDir(short)
  try {
    await mkdir(jobDir, { recursive: true })
    return await assembleAndDispatch(argv, source, cwd, extra, {
      sessionId: id,
      short,
      jobDir,
      freshDir: sessionId === undefined,
    })
  } catch (error) {
    // The fleet view removes its own job record
    if (source !== 'fleet') {
      await rm(jobDir, { recursive: true, force: true }).catch(() => {})
    }
    return {
      ok: false,
      error: `Couldn't start the session — ${errorMessage(error)}`,
    }
  }
}

async function assembleAndDispatch(
  argv: string[],
  source: 'shell' | 'fleet' | 'repl',
  cwd: string | undefined,
  extra: BgSpawnExtra | undefined,
  job: { sessionId: string; short: string; jobDir: string; freshDir: boolean },
): Promise<BgSpawnResult> {
  const { sessionId, short, jobDir, freshDir } = job
  const separator = argv.indexOf('--')
  const flags = separator >= 0 ? argv.slice(0, separator) : argv
  const agentName = eagerParseCliFlag('--agent', flags)
  const routineName = undefined as string | undefined
  const resumeTarget = parseResumeTarget(flags)
  const intent =
    separator >= 0
      ? argv.slice(separator + 1).join(' ')
      : argv.findLast(
          arg =>
            !arg.startsWith('-') &&
            arg.length > 0 &&
            arg !== resumeTarget &&
            arg !== agentName &&
            arg !== routineName,
        )
  const targetsSession = flags.some(
    arg =>
      arg === '-c' ||
      arg === '--continue' ||
      arg === '-r' ||
      arg === '--resume' ||
      arg.startsWith('--resume=') ||
      arg.startsWith('-r='),
  )
  const forkRequested = flags.includes('--fork-session')
  const resumesSelf = resumeTarget !== undefined && resumeTarget === sessionId
  const forkFlag = targetsSession && !forkRequested ? ['--fork-session'] : []
  const sessionFlags = resumesSelf
    ? []
    : ['--session-id', sessionId, ...forkFlag]
  const agentDefinition = agentName
    ? (
        await getAgentDefinitionsWithOverrides(cwd ?? getCwd())
      ).activeAgents.find(agent => agent.agentType === agentName)
    : undefined
  if (agentName && !agentDefinition && source === 'shell') {
    process.stderr.write(
      `warning: no agent named '${agentName}' — spawning with default template\n`,
    )
  }
  let routine = undefined as Routine | undefined
  let seeded = false
  let seedWrite: Promise<void> | undefined
  if (
    source !== 'fleet' &&
    (freshDir || (await readJobState(jobDir)) === null)
  ) {
    const seedIntent = extra?.intent ?? intent ?? ''
    const idle = !agentName && seedIntent === '' && !extra?.detail
    seedWrite = writeJobState(
      jobDir,
      createJobRecord({
        template: {
          name: agentName ?? routineName ?? 'bg',
          description: agentDefinition?.whenToUse ?? routine?.description ?? '',
          initialPrompt: agentDefinition?.initialPrompt,
        },
        routine: routineName,
        intent: seedIntent,
        name: extra?.name,
        detail:
          extra?.detail ??
          (idle
            ? routine
              ? `(idle — waiting for ${formatTriggers(routine.triggers)})`
              : '(idle — attach to send a prompt)'
            : undefined),
        tempo: idle ? 'idle' : undefined,
        sessionId,
        cwd: cwd ?? getCwd(),
        worktreePath: extra?.worktree?.path,
        worktreeBranch: extra?.worktree?.branch,
        worktreeHookBased: extra?.worktree?.hookBased,
        originCwd: extra?.worktree?.originCwd,
      }),
    )
      .then(() => {
        seeded = true
      })
      .catch(error =>
        logForDebugging(`bg seed state write failed: ${errorMessage(error)}`, {
          level: 'warn',
        }),
      )
  }
  const dispatch: Dispatch = {
      proto: DAEMON_PROTOCOL_VERSION,
      short,
      sessionId,
      createdAt: Date.now(),
      source: source === 'repl' ? 'slash' : source,
      cwd: cwd ?? getCwd(),
      launch:
        targetsSession && resumeTarget !== undefined
          ? {
              mode: 'resume',
              sessionId: resumeTarget,
              fork: !resumesSelf && (forkRequested || forkFlag.length > 0),
              flagArgs: [
                ...stripSessionTargetArgs(flags),
                ...(separator >= 0 ? argv.slice(separator) : []),
              ],
            }
          : { mode: 'prompt', args: [...sessionFlags, ...argv] },
      respawnFlags: stripSessionTargetArgs(flags),
      env: collectDispatchEnv(),
      worktree: extra?.worktree
        ? { path: extra.worktree.path, ownershipToken: sessionId }
        : undefined,
      isolation:
        agentDefinition?.isolation === 'worktree' &&
        agentDefinition.source !== 'built-in'
          ? 'worktree'
          : 'none',
      agent: agentName,
      routine: routineName,
      seed: { intent: extra?.intent ?? intent ?? '', name: extra?.name },
      cols: process.stdout.columns || undefined,
      rows: process.stdout.rows || undefined,
    },
    [, result] = await Promise.all([
      seedWrite ?? Promise.resolve(),
      dispatchBgSession(dispatch),
    ])
  if (result.ok) return { ok: true, short, sessionId }
  // The worker may be up even though the ack did not arrive
  if (result.reason === 'ack-timeout' || result.reason === 'enoconn') {
    const list = await sendControlRequest({
      proto: DAEMON_PROTOCOL_VERSION,
      op: 'list',
    })
    if (
      list.ok &&
      list.op === 'list' &&
      list.jobs.some(
        (entry: { short: string; nonce?: string; outcome?: string }) =>
          entry.short === short &&
          entry.nonce === result.nonce &&
          !entry.outcome,
      )
    ) {
      logForDebugging(
        `bg: daemon dispatch ${result.reason} but worker is live`,
        { level: 'warn' },
      )
      return { ok: true, short, sessionId }
    }
  }
  if (seeded) await rm(jobDir, { recursive: true, force: true }).catch(() => {})
  if (result.reason === 'stale-short') {
    return {
      ok: false,
      error:
        'Previous session is still shutting down — try again in a moment',
    }
  }
  return {
    ok: false,
    error: `Couldn't reach the background daemon (${describeDispatchFailure(result.reason)})${daemonHint('status')}`,
  }
}

/** `claude --bg` / `--background`. */
export async function handleBgFlag(argv: string[]): Promise<void> {
  const rest = argv.filter(arg => !BG_FLAGS.includes(arg))
  const result = await spawnBgSession(rest)
  if (!result.ok) {
    process.stderr.write(`${result.error}\n`)
    process.exit(1)
  }
  process.stdout.write(formatBgHints(result.short) + '\n')
}

function describeDispatchFailure(reason: DispatchFailureReason): string {
  switch (reason) {
    case 'daemon-unreachable':
      return 'not running'
    case 'ack-timeout':
      return 'timed out'
    case 'dispatch-write':
      return "couldn't write dispatch file"
    case 'enoconn':
      return 'socket missing'
    case 'stale-short':
      return 'id collision with a prior job'
  }
}

/** What to print after backgrounding a session. */
export function formatBgHints(short: string, note?: string): string {
  const hint = (command: string, description: string) =>
    chalk.dim('  ' + command.padEnd(26) + description)
  return [
    `backgrounded · ${chalk.cyan(short)}${note ? chalk.dim(` ${note}`) : ''}`,
    hint('claude agents', 'list sessions'),
    hint(`claude attach ${short}`, 'open in this terminal'),
    hint(`claude logs ${short}`, 'show recent output'),
    hint(`claude kill ${short}`, 'stop this session'),
  ].join('\n')
}

/** The session `--resume` / `-r` points at, before any `--`. */
export function parseResumeTarget(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    if (arg.startsWith('--resume=')) return arg.slice(9) || undefined
    if (arg.startsWith('-r=')) return arg.slice(3) || undefined
    if (arg === '--resume' || arg === '-r') {
      const next = argv[i + 1]
      return next && !next.startsWith('-') ? next : undefined
    }
  }
  return undefined
}

// The flags a restart of the session keeps: everything but the ones that pick
// which session to open
function stripSessionTargetArgs(argv: string[]): string[] {
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (
      arg === '--fork-session' ||
      arg === '-c' ||
      arg === '--continue' ||
      arg.startsWith('--resume=') ||
      arg.startsWith('-r=')
    ) {
      continue
    }
    if (arg === '--resume' || arg === '-r') {
      if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('-')) i++
      continue
    }
    rest.push(arg)
  }
  return rest
}

// Environment the worker takes from this process; the rest is the daemon's
function collectDispatchEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of [
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_INTERNAL_FC_OVERRIDES',
    'AWS_REGION',
    'AWS_DEFAULT_REGION',
    'AWS_PROFILE',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT',
    'GCLOUD_PROJECT',
  ]) {
    const value = process.env[name]
    if (value) env[name] = value
  }
  return env
}
