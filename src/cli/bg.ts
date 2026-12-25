// Background sessions: `claude --bg`, `attach`, `logs`, `stop` (`kill`),
// `respawn` and `rm`, and the dispatch chain behind them, shared with
// /background, left arrow on an empty prompt and the agents view.
import chalk from 'chalk'
import { randomUUID } from 'crypto'
import { mkdir, readdir, rm } from 'fs/promises'
import { attachToSession } from '../daemon/attach.js'
import { ensureDaemonOrOfferInstall } from '../daemon/coldStart.js'
import { sendControlRequest, subscribeToWorker } from '../daemon/link.js'
import {
  DAEMON_PROTOCOL_VERSION,
  type Dispatch,
  SHORT_ID_RE,
} from '../daemon/protocol.js'
import { respawnJob } from '../jobs/fleetViewDefaultAgent.js'
import { deleteJob, stopJob } from '../jobs/record.js'
import {
  createJobRecord,
  getJobDir,
  getJobsDir,
  isTerminalJobState,
  listJobs,
  readJobState,
  writeJobState,
} from '../jobs/state.js'
import type { Routine } from '../routines/loadRoutines.js'
// Side-effect import; no visible usage.
import '../routines/loadRoutines.js'
import { formatTriggers } from '../routines/triggers.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEventAsync,
} from '../services/analytics/index.js'
import { getAgentDefinitionsWithOverrides } from '../tools/AgentTool/loadAgentsDir.js'
import { eagerParseCliFlag } from '../utils/cliArgs.js'
import { getGlobalConfig } from '../utils/config.js'
import { getCwd } from '../utils/cwd.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import { peekForStdinData } from '../utils/process.js'
import {
  hasAutoModeOptIn,
  hasSkipDangerousModePermissionPrompt,
} from '../utils/settings/settings.js'
import { sleep } from '../utils/sleep.js'
import { dispatchBgSession, type DispatchFailureReason } from './bgDispatch.js'
import {
  bgSupervisorNoun,
  bgSupervisorNounCap,
  daemonHint,
} from './fleetGate.js'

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
  nameSource?: 'user' | 'auto'
  detail?: string
  worktree?: BgWorktree
}

export type BgSpawnResult =
  /** `idle`: no agent, prompt or detail was given to start on. */
  | { ok: true; short: string; sessionId: string; idle: boolean }
  /** `alive`: the session `short` is already running. */
  | { ok: false; error: string; alive?: boolean; short?: string }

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
      nameSource: seed.nameSource,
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
  /** `spare`: a session warmed ahead by the agents view. */
  source: 'shell' | 'fleet' | 'repl' | 'spare' = 'shell',
  cwd?: string,
  extra?: BgSpawnExtra,
  /** Lets the worker take up the Remote Control session of its job again. */
  reattachEnv?: Record<string, string>,
): Promise<BgSpawnResult> {
  const rejected = checkBgPermissionMode(argv)
  if (rejected) return { ok: false, error: rejected }
  const id = sessionId ?? randomUUID()
  const short = id.slice(0, 8)
  const jobDir = getJobDir(short)
  try {
    await mkdir(jobDir, { recursive: true })
    return await assembleAndDispatch(argv, source, cwd, extra, reattachEnv, {
      sessionId: id,
      short,
      jobDir,
      freshDir: sessionId === undefined,
    })
  } catch (error) {
    // Job records of fleet view sessions are the caller's to remove
    if (source !== 'fleet' && source !== 'spare') {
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
  source: 'shell' | 'fleet' | 'repl' | 'spare',
  cwd: string | undefined,
  extra: BgSpawnExtra | undefined,
  reattachEnv: Record<string, string> | undefined,
  job: { sessionId: string; short: string; jobDir: string; freshDir: boolean },
): Promise<BgSpawnResult> {
  const { sessionId, short, jobDir, freshDir } = job
  const separator = argv.indexOf('--')
  const flags = separator >= 0 ? argv.slice(0, separator) : argv
  const agentName = eagerParseCliFlag('--agent', flags)
  const routineName = undefined as string | undefined
  const explicitName =
    eagerParseCliFlag('--name', flags) ?? eagerParseCliFlag('-n', flags)
  const resumeTarget = parseResumeTarget(flags)
  const intent =
    separator >= 0
      ? argv.slice(separator + 1).join(' ')
      : lastPositionalArg(argv, resumeTarget)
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
  const sessionFreeFlags = stripSessionTargetArgs(flags)
  // Without `--` the positional arguments may hold the prompt, so a restart
  // keeps the flags only
  const respawnFlags =
    separator >= 0 ? sessionFreeFlags : flagsWithoutPositional(sessionFreeFlags)
  const resumesSelf = resumeTarget !== undefined && resumeTarget === sessionId
  const forkFlag = targetsSession && !forkRequested ? ['--fork-session'] : []
  const sessionFlags = resumesSelf
    ? []
    : ['--session-id', sessionId, ...forkFlag]
  if (
    source === 'shell' &&
    eagerParseCliFlag('--session-id', flags) !== undefined
  ) {
    process.stderr.write(
      'warning: --bg manages the session id; ignoring --session-id (use --resume <id> to continue an existing session)\n',
    )
  }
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
  const seedIntent = extra?.intent ?? intent ?? ''
  const idle = !agentName && seedIntent === '' && !extra?.detail
  let seeded = false
  let seedWrite: Promise<void> | undefined
  if (source !== 'fleet' && source !== 'spare') {
    const state = freshDir ? null : await readJobState(jobDir)
    if (state === null) {
      seedWrite = writeJobState(
        jobDir,
        createJobRecord({
          template: {
            name: agentName ?? routineName ?? 'bg',
            description:
              agentDefinition?.whenToUse ?? routine?.description ?? '',
            initialPrompt: agentDefinition?.initialPrompt,
          },
          routine: routineName,
          respawnFlags,
          intent: seedIntent,
          name: explicitName ?? extra?.name,
          nameSource: explicitName ? 'user' : extra?.nameSource,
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
          logForDebugging(
            `bg seed state write failed: ${errorMessage(error)}`,
            { level: 'warn' },
          ),
        )
    } else if (respawnFlags.length > 0 && state.respawnFlags.length === 0) {
      seedWrite = writeJobState(jobDir, { ...state, respawnFlags }).catch(
        error =>
          logForDebugging(
            `bg respawnFlags patch failed: ${errorMessage(error)}`,
            { level: 'warn' },
          ),
      )
    }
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
                ...sessionFreeFlags,
                ...(separator >= 0 ? argv.slice(separator) : []),
              ],
            }
          : {
              mode: 'prompt',
              args: [...sessionFlags, ...stripSessionIdArgs(argv)],
            },
      respawnFlags: sessionFreeFlags,
      env: collectDispatchEnv(),
      reattachEnv,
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
      seed: {
        intent: extra?.intent ?? intent ?? '',
        name: explicitName ?? extra?.name,
      },
      cols: process.stdout.columns || undefined,
      rows: process.stdout.rows || undefined,
    },
    [, result] = await Promise.all([
      seedWrite ?? Promise.resolve(),
      dispatchBgSession(dispatch),
    ])
  if (result.ok) return { ok: true, short, sessionId, idle }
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
      await logEventAsync('tengu_bg_dispatch_rescued', {
        reason_ack_timeout: result.reason === 'ack-timeout',
        reason_enoconn: result.reason === 'enoconn',
      })
      return { ok: true, short, sessionId, idle }
    }
  }
  if (seeded) await rm(jobDir, { recursive: true, force: true }).catch(() => {})
  if (result.reason === 'short-alive') {
    return {
      ok: false,
      alive: true,
      short,
      error: `Session ${short} is already running — \`claude attach ${short}\` to join it`,
    }
  }
  if (result.reason === 'stale-short') {
    return {
      ok: false,
      error:
        'Previous session is still shutting down — try again in a moment',
    }
  }
  return {
    ok: false,
    error: `Couldn't reach the ${bgSupervisorNoun()} (${describeDispatchFailure(result.reason)})${daemonHint('status')}`,
  }
}

/** `claude --bg` / `--background`. */
export async function handleBgFlag(argv: string[]): Promise<void> {
  const rest = argv.filter(arg => !BG_FLAGS.includes(arg))
  const stdinText = await readBgStdin()
  const result = await spawnBgSession(
    stdinText ? withStdinPositional(rest, stdinText) : rest,
  )
  if (!result.ok) {
    process.stderr.write(`${result.error}\n`)
    process.exit(1)
  }
  process.stdout.write(
    formatBgHints(
      result.short,
      result.idle ? '(idle — attach to send a prompt)' : undefined,
    ) + '\n',
  )
}

/** The most characters of piped stdin that `--bg` passes on. */
const MAX_PIPED_STDIN_CHARS = 1048576

/**
 * The piped input, without its final newline. Empty on a terminal, or when
 * neither data nor the end of the input arrives within 3 seconds.
 */
export async function readBgStdin(
  stream: NodeJS.ReadStream = process.stdin,
): Promise<string> {
  if (stream.isTTY) return ''
  stream.setEncoding('utf8')
  let text = '',
    truncated = false
  const onData = (chunk: string) => {
    if (truncated) return
    if (text.length + chunk.length > MAX_PIPED_STDIN_CHARS) {
      text += chunk.slice(0, MAX_PIPED_STDIN_CHARS - text.length)
      truncated = true
      return
    }
    text += chunk
  }
  stream.on('data', onData)
  const timedOut = await peekForStdinData(stream, 3000)
  stream.off('data', onData)
  if (timedOut) return ''
  if (truncated) {
    process.stderr.write(
      `warning: piped stdin exceeds ${MAX_PIPED_STDIN_CHARS} bytes, truncated\n`,
    )
  }
  return text.replace(/\r?\n$/, '')
}

/**
 * Add the piped input to the arguments of a dispatch: to what follows `--`,
 * else to the last positional argument, else after a new `--`.
 */
export function withStdinPositional(
  argv: string[],
  stdinText: string,
): string[] {
  const separator = argv.indexOf('--')
  if (separator >= 0) {
    const prompt = argv.slice(separator + 1).join(' ')
    return [
      ...argv.slice(0, separator),
      '--',
      prompt ? `${prompt}\n${stdinText}` : stdinText,
    ]
  }
  let last = -1
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg.startsWith('-')) {
      // `--flag=value` carries its value
      if (arg.includes('=')) continue
      const next = argv[i + 1]
      // The next argument is skipped as the value of a flag that takes one,
      // or when it does not look like a flag
      if (
        next !== undefined &&
        (RESPAWN_VALUE_FLAGS.has(arg) || !next.startsWith('-'))
      ) {
        i++
      }
      continue
    }
    last = i
  }
  if (last >= 0) {
    const result = [...argv]
    result[last] = `${argv[last]}\n${stdinText}`
    return result
  }
  return [...argv, '--', stdinText]
}

function describeDispatchFailure(
  reason: Exclude<DispatchFailureReason, 'short-alive'>,
): string {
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
    hint(`claude stop ${short}`, 'stop this session'),
  ].join('\n')
}

// The one job whose id starts with `prefix`; prints why and exits otherwise
async function resolveJobShort(
  prefix: string | undefined,
  usage: string,
): Promise<string> {
  if (!prefix) {
    process.stderr.write(`Usage: ${usage}\n`)
    process.exit(1)
  }
  const entries = await readdir(getJobsDir()).catch(() => [])
  const matches = entries
    .filter(name => SHORT_ID_RE.test(name))
    .filter(name => name.startsWith(prefix))
  if (matches.length === 1) return matches[0]!
  process.stderr.write(
    matches.length === 0
      ? `No job matching '${prefix}'. Run 'claude agents' to list running sessions.\n`
      : `Ambiguous prefix '${prefix}', matches: ${matches.join(', ')}\n`,
  )
  process.exit(1)
}

/** `claude logs <id>`: the recent output of a running session. */
export async function logsHandler(id: string | undefined): Promise<void> {
  const short = await resolveJobShort(id, 'claude logs <id>')
  const tail = await new Promise<string[] | string>(resolve => {
    const unsubscribe = subscribeToWorker(
      short,
      500,
      frame => {
        if (frame.type === 'snapshot') {
          unsubscribe()
          resolve(frame.streamTail)
        }
      },
      reason => {
        unsubscribe()
        resolve(reason)
      },
    )
  })
  if (typeof tail === 'string') {
    process.stderr.write(`Couldn't read logs for ${short} — ${tail}\n`)
    process.exit(1)
  }
  process.stdout.write(tail.join(''))
}

/** `claude attach <id>`: open the session in this terminal. */
export async function attachHandler(id: string | undefined): Promise<void> {
  const short = await resolveJobShort(id, 'claude attach <id>')
  const daemon = await ensureDaemonOrOfferInstall()
  if (!daemon.ok) {
    process.stderr.write(
      `Couldn't attach — ${bgSupervisorNoun()} is unavailable (${daemon.reason})${daemonHint('status')}\n`,
    )
    return process.exit(1)
  }
  let attachedAt = Date.now()
  let result = await attachToSession(short)
  for (
    let attempt = 0;
    result.msg && /ERESPAWNING|ESTARTING/.test(result.msg) && attempt < 20;
    attempt++
  ) {
    if (attempt === 0 && result.msg.includes('ERESPAWNING')) {
      process.stderr.write('Migrating job to attachable PTY…\n')
    }
    await sleep(500)
    attachedAt = Date.now()
    result = await attachToSession(short)
  }
  // Dropped right away while the job is still listed: it is respawning
  if (result.outcome === 'disconnected' && Date.now() - attachedAt < 2000) {
    const list = await sendControlRequest({
      proto: DAEMON_PROTOCOL_VERSION,
      op: 'list',
    })
    if (
      list.ok &&
      list.op === 'list' &&
      list.jobs.some(
        (job: { short: string; outcome?: string }) =>
          job.short === short && !job.outcome,
      )
    ) {
      process.stderr.write(`Session ${short} is respawning — reconnecting…\n`)
      await sleep(500)
      result = await attachToSession(short)
    }
  }
  if (result.outcome === 'detached' && result.msg) {
    process.stderr.write(`${result.msg}\n`)
  }
  if (result.outcome === 'disconnected') {
    process.stderr.write(
      `Session ${short} closed the connection — it may have exited or be respawning. Run \`claude attach ${short}\` to try again.\n`,
    )
  }
  if (result.outcome === 'error') {
    const reason = result.msg?.includes('ERESPAWNING')
      ? 'Job is respawning after an upgrade — try attach again in a moment.'
      : result.msg && /ENOENT|ECONNREFUSED|ESTARTING/.test(result.msg)
        ? `${bgSupervisorNounCap()} is restarting — try again in a moment.`
        : (result.msg ?? 'unknown')
    process.stderr.write(`Couldn't attach to ${short} — ${reason}\n`)
  }
  process.exit(result.outcome === 'error' ? 1 : 0)
}

/** `claude respawn <id>|--all`: restart sessions, running ones included. */
export async function respawnHandler(
  target: string | undefined,
): Promise<void> {
  if (!target) {
    process.stderr.write('usage: claude respawn <id>|--all\n')
    process.exitCode = 1
    return
  }
  const daemon = await ensureDaemonOrOfferInstall()
  if (!daemon.ok) {
    process.stderr.write(
      `Couldn't respawn — ${bgSupervisorNoun()} is unavailable (${daemon.reason})${daemonHint('status')}\n`,
    )
    process.exitCode = 1
    return
  }
  if (target === '--all') {
    const jobs = await listJobs()
    const live = jobs.filter(job => !isTerminalJobState(job.state.state))
    if (live.length === 0) {
      process.stdout.write('no live jobs to respawn\n')
      return
    }
    for (const job of live) {
      const result = await respawnJob(job.id, {
        force: true,
        knownState: job.state,
      })
      if (result.ok) process.stdout.write(`respawned ${job.id}\n`)
      else {
        process.exitCode = 1
        process.stderr.write(`${job.id}: ${result.error}\n`)
      }
    }
    return
  }
  const entries = await readdir(getJobsDir()).catch(() => [])
  const matches = entries
    .filter(name => SHORT_ID_RE.test(name))
    .filter(name => name.startsWith(target))
  if (matches.length !== 1) {
    process.stderr.write(
      matches.length === 0
        ? `No job matching '${target}'\n`
        : `Ambiguous prefix '${target}', matches: ${matches.join(', ')}\n`,
    )
    process.exitCode = 1
    return
  }
  const short = matches[0]!
  const result = await respawnJob(short, { force: true })
  if (!result.ok) {
    process.stderr.write(`${result.error}\n`)
    process.exitCode = 1
    return
  }
  process.stdout.write(`respawned ${short}\n`)
}

/** `claude stop <id>`: stop the session, keeping its job and worktree. */
export async function stopHandler(id: string | undefined): Promise<void> {
  const short = await resolveJobShort(id, 'claude stop <id>')
  const { confirmed, error } = await stopJob(short)
  if (!confirmed) {
    process.stderr.write(
      error
        ? `couldn't confirm ${short} was stopped — ${error}\n`
        : `couldn't confirm ${short} was stopped — the background service may be restarting. Try again in a moment.\n`,
    )
    process.exit(1)
    return
  }
  process.stdout.write(`stopped ${short}\n`)
  const state = await readJobState(getJobDir(short))
  await logEventAsync('tengu_bg_agent_action', {
    action:
      'stop' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    source:
      'cli' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    jobSessionId: (state?.sessionId ??
      '') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  if (state?.worktreePath) {
    process.stdout.write(
      chalk.dim(
        `  worktree retained at ${state.worktreePath}\n  run 'claude rm ${short}' to remove worktree and job state\n`,
      ),
    )
  }
}

/** `claude rm <id>`: end the job and delete its worktree and state. */
export async function rmHandler(id: string | undefined): Promise<void> {
  if (!id) {
    process.stderr.write('Usage: claude rm <id>\n')
    process.exit(1)
  }
  const entries = await readdir(getJobsDir()).catch(() => [])
  const matches = entries
    .filter(name => SHORT_ID_RE.test(name))
    .filter(name => name.startsWith(id))
  if (matches.length !== 1) {
    process.stderr.write(
      matches.length === 0
        ? `No job matching '${id}'\n`
        : `Ambiguous prefix '${id}', matches: ${matches.join(', ')}\n`,
    )
    process.exit(1)
  }
  const short = matches[0]!
  const state = await readJobState(getJobDir(short))
  const { removed, error } = await deleteJob(short)
  if (!removed) {
    process.stderr.write(
      `couldn't confirm ${short} was stopped — ${error ?? 'the background service may be restarting. Try again in a moment.'}\n`,
    )
    process.exit(1)
  }
  await logEventAsync('tengu_bg_agent_action', {
    action:
      'delete' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    source:
      'cli' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    jobSessionId: (state?.sessionId ??
      '') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  process.stdout.write(
    `removed ${short}` +
      (state?.worktreePath ? `\n  worktree: ${state.worktreePath}` : '') +
      '\n',
  )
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
      arg.startsWith('-r=') ||
      arg.startsWith('--session-id=')
    ) {
      continue
    }
    if (arg === '--resume' || arg === '-r' || arg === '--session-id') {
      if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('-')) i++
      continue
    }
    rest.push(arg)
  }
  return rest
}

// The arguments of a prompt dispatch without a `--session-id` of the caller;
// what follows `--` is kept as it is
function stripSessionIdArgs(argv: string[]): string[] {
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') {
      rest.push(...argv.slice(i))
      break
    }
    if (arg.startsWith('--session-id=')) continue
    if (arg === '--session-id') {
      if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('-')) i++
      continue
    }
    rest.push(arg)
  }
  return rest
}

// Why `--bg` cannot start with these arguments, or null: the modes that need
// a consent given in an interactive session
function checkBgPermissionMode(argv: string[]): string | null {
  const separator = argv.indexOf('--'),
    flags = separator >= 0 ? argv.slice(0, separator) : argv,
    mode = eagerParseCliFlag('--permission-mode', flags)
  if (
    (mode === 'bypassPermissions' ||
      flags.includes('--dangerously-skip-permissions') ||
      flags.includes('--allow-dangerously-skip-permissions')) &&
    !hasSkipDangerousModePermissionPrompt() &&
    !getGlobalConfig().bypassPermissionsModeAccepted
  ) {
    return '--bg with bypassPermissions requires accepting the disclaimer first. Run `claude --dangerously-skip-permissions` once interactively.'
  }
  if (mode === 'auto' && !hasAutoModeOptIn()) {
    return '--bg with auto mode requires opting in first. Run `claude --permission-mode auto` once interactively.'
  }
  return null
}

// Flags whose next argument is their value
const RESPAWN_VALUE_FLAGS = new Set([
  '--model',
  '-m',
  '--permission-mode',
  '--agent',
  '--agents',
  '--routine',
  '--effort',
  '--add-dir',
  '--mcp-config',
  '--settings',
  '--setting-sources',
  '--system-prompt',
  '--system-prompt-file',
  '--append-system-prompt',
  '--append-system-prompt-file',
  '--fallback-model',
  '--advisor',
  '--channels',
  '--permission-prompt-tool',
  '--allowed-tools',
  '--allowedTools',
  '--disallowed-tools',
  '--disallowedTools',
  '--tools',
  '--session-id',
  '--debug-file',
  '-n',
  '--name',
  '--autocompact',
  '--betas',
  '--file',
  '--max-budget-usd',
  '--max-thinking-tokens',
  '--max-turns',
  '--task-budget',
  '--plan-mode-instructions',
  '--plugin-dir',
  '--resume-session-at',
  '--rewind-files',
  '--thinking',
  '--thinking-display',
])

// The prompt of a launch without `--`: the last positional argument that is
// neither the value of a flag nor the resume target
function lastPositionalArg(
  argv: string[],
  resumeTarget: string | undefined,
): string | undefined {
  let last: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg.startsWith('-')) {
      if (RESPAWN_VALUE_FLAGS.has(arg) && argv[i + 1] !== undefined) i++
      continue
    }
    if (arg.length > 0 && arg !== resumeTarget) last = arg
  }
  return last
}

/**
 * The flags of a launch without `--`: values of the flags above stay with
 * them, `--flag=value` is kept whole, and an unknown flag followed by an
 * argument is dropped with it.
 */
export function flagsWithoutPositional(argv: string[]): string[] {
  const flags: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith('-')) continue
    if (arg.includes('=')) {
      flags.push(arg)
      continue
    }
    const next = argv[i + 1],
      nextIsArgument = next !== undefined && !next.startsWith('-')
    if (RESPAWN_VALUE_FLAGS.has(arg)) {
      flags.push(arg)
      if (next !== undefined) {
        flags.push(next)
        i++
      }
    } else if (nextIsArgument) {
      i++
    } else {
      flags.push(arg)
    }
  }
  return flags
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
