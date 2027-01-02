// FleetView dispatch: the selectable agents and repositories, new jobs, the
// pre-warmed spare session and respawn.
import { randomUUID } from 'crypto'
import { mkdir, readdir, rm, stat, writeFile } from 'fs/promises'
import { join } from 'path'
import { spawnBgSession } from '../cli/bg.js'
import { isLowMemory } from '../daemon/lowMemory.js'
import { parseReferences } from '../history.js'
import {
  ROUTINES_DISABLED_MESSAGE,
  ROUTINES_POLICY,
} from '../routines/policy.js'
import {
  logFeatureBad,
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import {
  isPolicyAllowed,
  waitForPolicyLimitsToLoad,
} from '../services/policyLimits/index.js'
import { CLAUDE_AGENT } from '../tools/AgentTool/built-in/claudeAgent.js'
import {
  type AgentDefinition,
  getAgentDefinitionsWithOverrides,
  isCustomAgent,
} from '../tools/AgentTool/loadAgentsDir.js'
import type { PastedContent } from '../utils/config.js'
import { getCwd } from '../utils/cwd.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage, getErrnoCode } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import {
  canonicalizePath,
  getProjectDir,
  hasConversationMessages,
} from '../utils/sessionStoragePortable.js'
import { sleep } from '../utils/sleep.js'
import {
  deleteJob,
  isJobAlive,
  isJobPresent,
  JOB_NOT_RUNNING_MESSAGE,
  replyToJob,
  stopJob,
  withPendingReply,
} from './record.js'
import {
  bridgeReattachEnv,
  createJobRecord,
  getJobDir,
  invalidateJobState,
  isExecJob,
  isSettledJob,
  type JobState,
  readJobState,
  writeJobState,
} from './state.js'

// The `{name, description, initialPrompt, color}` entry for an agent definition
function toFleetViewAgentEntry(agent: AgentDefinition) {
  return {
    name: agent.agentType,
    description: agent.whenToUse,
    initialPrompt: agent.initialPrompt,
    color: agent.color,
  }
}

export type FleetViewAgent = ReturnType<typeof toFleetViewAgentEntry>

export const FLEET_VIEW_DEFAULT_AGENT = toFleetViewAgentEntry(CLAUDE_AGENT)

/** The agents FleetView offers: custom ones, not built-in or plugin agents. */
export async function listFleetViewAgents(
  cwd: string,
): Promise<FleetViewAgent[]> {
  const { activeAgents } = await getAgentDefinitionsWithOverrides(cwd)
  return activeAgents.filter(isCustomAgent).map(toFleetViewAgentEntry)
}

/**
 * Git repositories directly under `dir`, by name: directories and symlinks
 * holding `.git`, skipping dot files and names with whitespace.
 */
export async function listSubRepos(
  dir: string,
): Promise<Record<string, string>> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return {}
  }
  const checks = entries
      .filter(
        entry =>
          (entry.isDirectory() || entry.isSymbolicLink()) &&
          !entry.name.startsWith('.') &&
          !/\s/.test(entry.name),
      )
      .map(async entry => {
        const path = join(dir, entry.name)
        try {
          await stat(join(path, '.git'))
          return [entry.name, path] as const
        } catch {
          return null
        }
      }),
    repos = (await Promise.all(checks)).filter(repo => repo !== null)
  return Object.fromEntries(repos)
}

/**
 * `prompt` with each pasted image reference replaced by the image's file path.
 * An image without one is written into the job's directory.
 */
export async function replaceImageRefsWithPaths(
  prompt: string,
  pastedContents: Record<number, PastedContent>,
  short: string,
): Promise<string> {
  const refs = parseReferences(prompt).filter(
    ref => pastedContents[ref.id]?.type === 'image',
  )
  if (refs.length === 0) return prompt
  const jobDir = getJobDir(short)
  let result = prompt
  for (let i = refs.length - 1; i >= 0; i--) {
    const ref = refs[i]!
    const image = pastedContents[ref.id]!
    let path = image.sourcePath
    if (!path) {
      await mkdir(jobDir, { recursive: true })
      const extension = (image.mediaType ?? 'image/png').split('/')[1] ?? 'png'
      path = join(jobDir, `pasted-${ref.id}.${extension}`)
      await writeFile(path, image.content, { encoding: 'base64' })
    }
    result =
      result.slice(0, ref.index) +
      path +
      result.slice(ref.index + ref.match.length)
  }
  return result
}

// The `claude agents` options every session dispatched from the view gets
let dispatchExtraArgs: string[] = []

export function setDispatchExtraArgs(args: string[]): void {
  dispatchExtraArgs = args
}

export function getDispatchExtraArgs(): string[] {
  return dispatchExtraArgs
}

/** The `claude agents` defaults of the sessions dispatched from the view. */
export type DispatchDefaults = {
  permissionMode?: string
  model?: string
  effort?: string
  // `--allow-dangerously-skip-permissions`: bypass is available, not the mode
  allowBypass?: boolean
}

// The defaults as CLI arguments
function dispatchDefaultArgs(defaults: DispatchDefaults | undefined): string[] {
  if (!defaults) return []
  return [
    ...(defaults.model ? ['--model', defaults.model] : []),
    ...(defaults.effort ? ['--effort', defaults.effort] : []),
    ...(defaults.permissionMode && defaults.permissionMode !== 'default'
      ? ['--permission-mode', defaults.permissionMode]
      : []),
    ...(defaults.allowBypass ? ['--allow-dangerously-skip-permissions'] : []),
  ]
}

export type DispatchResult = {
  ok: boolean
  jobId?: string
  /** The session the job runs, which names the job when it was dispatched. */
  sessionId?: string
  error?: string
  /** A short code for why the session did not start. */
  reason?: string
}

/**
 * Create a job record and start its session. With a routine and no prompt the
 * job waits for the routine's trigger. A routine job is refused when the
 * organization's policy disables routines. The record keeps the arguments the
 * session is started with, so that a restart uses them too.
 */
export async function dispatchFleetViewJob(
  agent: FleetViewAgent,
  prompt: string,
  sessionId?: string,
  cwd?: string,
  routine?: string,
  defaults?: DispatchDefaults,
): Promise<DispatchResult> {
  if (routine) {
    await waitForPolicyLimitsToLoad()
    if (!isPolicyAllowed(ROUTINES_POLICY)) {
      return { ok: false, error: ROUTINES_DISABLED_MESSAGE }
    }
  }
  logForDebugging('[PERF:bg-dispatch-start]')
  const newSessionId = sessionId ?? randomUUID(),
    short = newSessionId.slice(0, 8),
    jobCwd = cwd ?? getCwd(),
    agentArgs = routine ? ['--routine', routine] : ['--agent', agent.name],
    respawnFlags = [
      ...dispatchExtraArgs,
      ...agentArgs,
      ...dispatchDefaultArgs(defaults),
    ],
    jobDir = getJobDir(short)
  try {
    await mkdir(jobDir, { recursive: true })
    await writeJobState(
      jobDir,
      createJobRecord({
        template: (routine
          ? { name: routine, description: '' }
          : agent) as FleetViewAgent,
        routine,
        respawnFlags,
        intent: prompt,
        ...(routine &&
          !prompt && {
            tempo: 'idle' as const,
            detail: '(idle — waiting for trigger)',
          }),
        sessionId: newSessionId,
        cwd: jobCwd,
        originCwd: jobCwd,
      }),
    )
  } catch (error) {
    await rm(jobDir, { recursive: true, force: true }).catch(() => {})
    invalidateJobState(jobDir)
    logFeatureBad('fleet_view_dispatch', 'state_write_failed', {
      errno: (getErrnoCode(error) ??
        'unknown') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: false,
      error: `Couldn't create the job — ${errorMessage(error)}`,
    }
  }
  const argv = [...respawnFlags, ...(prompt ? ['--', prompt] : [])],
    startedAt = Date.now()
  let spawned = await spawnBgSession(argv, newSessionId, 'fleet', jobCwd)
  if (
    !spawned.ok &&
    !spawned.alive &&
    spawned.reason === 'ack_timeout' &&
    Date.now() - startedAt < 2000
  ) {
    logForDebugging(
      `bg: dispatch fast-failed (${Date.now() - startedAt}ms) — retrying once`,
      { level: 'warn' },
    )
    await sleep(500)
    spawned = await spawnBgSession(argv, newSessionId, 'fleet', jobCwd)
  }
  if (!spawned.ok) {
    // A session already running under this id keeps its job
    if (spawned.alive) {
      logFeatureSad('fleet_view_dispatch', 'alive_collision')
      return { ok: false, error: spawned.error }
    }
    // deleteJob keeps the directory of a job it cannot confirm stopped
    await stopJob(short).catch(() => {})
    await rm(jobDir, { recursive: true, force: true }).catch(() => {})
    invalidateJobState(jobDir)
    ;(spawned.reason === 'gate_blocked' ? logFeatureSad : logFeatureBad)(
      'fleet_view_dispatch',
      spawned.reason ?? 'spawn_failed',
    )
    return { ok: false, error: spawned.error, reason: spawned.reason }
  }
  logForDebugging('[PERF:bg-dispatch-end]')
  if (spawned.rescued) logFeatureSad('fleet_view_dispatch', 'rescued')
  else logFeatureOk('fleet_view_dispatch')
  return { ok: true, jobId: spawned.short, sessionId: newSessionId }
}

/** Gate of `--bg --exec` and the view's `!command` dispatch: always off. */
export function isBgExecEnabled(): boolean {
  return false
}

/** The template of a job that runs a shell command instead of an agent. */
const EXEC_JOB_TEMPLATE = { name: 'exec', description: '' }

/** Dispatch `command` as an exec job. */
export async function dispatchExecJob(
  command: string,
  sessionId?: string,
  cwd?: string,
): Promise<DispatchResult> {
  const newSessionId = sessionId ?? randomUUID(),
    short = newSessionId.slice(0, 8),
    jobCwd = cwd ?? getCwd(),
    jobDir = getJobDir(short)
  try {
    await mkdir(jobDir, { recursive: true })
    await writeJobState(
      jobDir,
      createJobRecord({
        template: EXEC_JOB_TEMPLATE,
        intent: command,
        sessionId: newSessionId,
        cwd: jobCwd,
        originCwd: jobCwd,
      }),
    )
  } catch (error) {
    await rm(jobDir, { recursive: true, force: true }).catch(() => {})
    invalidateJobState(jobDir)
    logFeatureBad('fleet_view_dispatch', 'state_write_failed', {
      errno: (getErrnoCode(error) ??
        'unknown') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      ok: false,
      error: `Couldn't create the job — ${errorMessage(error)}`,
    }
  }
  const spawned = await spawnBgSession(
    [],
    newSessionId,
    'fleet',
    jobCwd,
    { intent: command, exec: command },
  )
  if (!spawned.ok) {
    // A session already running under this id keeps its job
    if (spawned.alive) {
      logFeatureSad('fleet_view_dispatch', 'alive_collision')
      return { ok: false, error: spawned.error }
    }
    // deleteJob keeps the directory of a job it cannot confirm stopped
    await stopJob(short).catch(() => {})
    await rm(jobDir, { recursive: true, force: true }).catch(() => {})
    invalidateJobState(jobDir)
    logFeatureBad('fleet_view_dispatch', spawned.reason ?? 'spawn_failed')
    return { ok: false, error: spawned.error, reason: spawned.reason }
  }
  logFeatureOk('fleet_view_dispatch')
  return { ok: true, jobId: spawned.short, sessionId: newSessionId }
}

/** A pre-warmed session of the default agent, waiting for a prompt. */
type SpareSession = {
  jobId: string
  sessionId: string
  cwd: string
  ready: boolean
  /** The dispatch defaults it was started with. */
  defaults?: DispatchDefaults
}

let spareSession: SpareSession | null = null
let sparePrewarm: Promise<void> | null = null
let spareDisabled = false

export function getSpareSession(): SpareSession | null {
  return spareSession
}

/** Called when the spare shows up in the session registry. */
export function markSpareSessionReady(sessionId: string): void {
  if (spareSession?.sessionId === sessionId) spareSession.ready = true
}

/**
 * Start a spare session in `cwd` unless there is one, one is being started,
 * the spare has been discarded or memory is low. `reset` lifts the discard
 * first.
 */
export async function prewarmSpareSession(
  cwd: string,
  reset = false,
  defaults?: DispatchDefaults,
): Promise<void> {
  if (reset) spareDisabled = false
  if (spareSession || sparePrewarm || spareDisabled) return
  if (isLowMemory()) {
    logFeatureSad('job_spare_ensure', 'low_mem')
    return
  }
  const sessionId = randomUUID(),
    short = sessionId.slice(0, 8)
  logForDebugging(`[PERF:bg-spare-start] ${short}`)
  sparePrewarm = (async () => {
    try {
      const spareCwd = await canonicalizePath(cwd)
      const spawned = await spawnBgSession(
        [
          ...dispatchExtraArgs,
          '--agent',
          FLEET_VIEW_DEFAULT_AGENT.name,
          ...dispatchDefaultArgs(defaults),
        ],
        sessionId,
        'spare',
        spareCwd,
      )
      if (!spawned.ok) {
        await deleteJob(short, { internal: true }).catch(() => {})
        ;(spawned.reason === 'gate_blocked' ? logFeatureSad : logFeatureBad)(
          'job_spare_ensure',
          spawned.reason ?? 'spawn_failed',
        )
        return
      }
      if (spareDisabled) {
        await deleteJob(short, { internal: true })
        logFeatureSad('job_spare_ensure', 'discarded_after_spawn')
        return
      }
      spareSession = {
        jobId: short,
        sessionId,
        cwd: spareCwd,
        ready: false,
        defaults,
      }
      logForDebugging(`[PERF:bg-spare-spawned] ${short}`)
      logFeatureOk('job_spare_ensure')
    } catch {
      await deleteJob(short, { internal: true }).catch(() => {})
      logFeatureBad('job_spare_ensure', 'threw')
    }
  })()
  try {
    await sparePrewarm
  } finally {
    sparePrewarm = null
  }
}

/**
 * Turn the spare into the job for `prompt` by replying to it, then write the
 * job record over the one on disk. Without a spare, or when the reply fails,
 * the spare's job is deleted and the prompt is dispatched to a new session;
 * when the delete cannot be confirmed, the new session gets another id and the
 * spare's job directory is kept.
 */
export async function claimSpareSession(
  prompt: string,
): Promise<DispatchResult> {
  logForDebugging('[PERF:bg-claim-start]')
  const spare = spareSession
  spareSession = null
  const dispatchCold = async (
    reason: string,
    detail?: string,
  ): Promise<DispatchResult> => {
    logForDebugging(
      `[bg-spare] claim miss (${reason})${detail ? `: ${detail}` : ''}`,
    )
    logEvent('tengu_bg_spare_claim_fail', {
      reason:
        reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    if (spare) {
      const { removed, error } = await deleteJob(spare.jobId, {
        internal: true,
      })
      if (!removed) {
        logFeatureBad('job_claim_spare', 'job_claim_spare_delete_failed')
        logForDebugging(
          `[bg-spare] deleteJob unconfirmed (${error ?? 'unknown'}) — cold-dispatching with fresh sessionId; spare ${spare.jobId} dir preserved`,
          { level: 'warn' },
        )
        return dispatchFleetViewJob(
          FLEET_VIEW_DEFAULT_AGENT,
          prompt,
          undefined,
          spare.cwd,
          undefined,
          spare.defaults,
        )
      }
    }
    logFeatureSad('job_claim_spare', reason)
    return dispatchFleetViewJob(
      FLEET_VIEW_DEFAULT_AGENT,
      prompt,
      spare?.sessionId,
      spare?.cwd,
      undefined,
      spare?.defaults,
    )
  }
  if (!spare) return dispatchCold('no-spare')
  const state = withPendingReply(
    createJobRecord({
      template: FLEET_VIEW_DEFAULT_AGENT,
      respawnFlags: [
        ...dispatchExtraArgs,
        '--agent',
        FLEET_VIEW_DEFAULT_AGENT.name,
        ...dispatchDefaultArgs(spare.defaults),
      ],
      intent: prompt,
      sessionId: spare.sessionId,
      cwd: spare.cwd,
      originCwd: spare.cwd,
    }),
    prompt,
  )
  try {
    const failure = await replyToJob(spare.jobId, prompt, undefined, state)
    if (failure) {
      return dispatchCold(
        failure === JOB_NOT_RUNNING_MESSAGE ? 'enojob' : 'reply',
        failure,
      )
    }
  } catch (error) {
    return dispatchCold('reply-throw', errorMessage(error))
  }
  await writeJobState(getJobDir(spare.jobId), state).catch(logError)
  logForDebugging('[PERF:bg-claim-end]')
  logFeatureOk('job_claim_spare')
  logFeatureOk('fleet_view_dispatch')
  return { ok: true, jobId: spare.jobId, sessionId: spare.sessionId }
}

/** Stop pre-warming and delete the spare. */
export async function discardSpareSession(): Promise<void> {
  spareDisabled = true
  if (sparePrewarm) await sparePrewarm.catch(() => {})
  const spare = spareSession
  spareSession = null
  if (spare) await deleteJob(spare.jobId, { internal: true })
}

export type RespawnResult = {
  ok: boolean
  alive?: boolean
  state?: JobState
  /** The id the restarted session runs under. */
  short?: string
  error?: string
}

/**
 * Restart a job's session, resuming its transcript when it has a
 * conversation and otherwise sending its intent again. A running job is left
 * alone unless `force` is set.
 */
export async function respawnJob(
  short: string,
  opts?: {
    force?: boolean
    knownState?: JobState
    knownAlive?: boolean
    initialPrompt?: string
  },
): Promise<RespawnResult> {
  if (opts?.knownAlive && opts.knownState && !opts.force) {
    return {
      ok: false,
      alive: true,
      short: opts.knownState.daemonShort ?? short,
      state: opts.knownState,
      error: `Session ${short} is already running`,
    }
  }
  const jobDir = getJobDir(short),
    state = opts?.knownState ?? (await readJobState(jobDir))
  if (!state) {
    logFeatureBad('job_respawn', 'job_respawn_state_missing')
    return {
      ok: false,
      error: "Can't respawn — that job's saved state is missing",
      alive: false,
    }
  }
  // The daemon may run the job under another short id than its own
  const daemonShort = state.daemonShort ?? short,
    alive = await isJobAlive(daemonShort)
  if (!opts?.force && alive) {
    return {
      ok: false,
      alive: true,
      short: daemonShort,
      state,
      error: `Session ${short} is already running`,
    }
  }
  // A finished exec job is not run again, only forced restarts run it
  if (!opts?.force && isExecJob(state)) {
    if (await isJobPresent(daemonShort)) {
      return {
        ok: false,
        alive: true,
        short: daemonShort,
        state,
        error: `Session ${short} has exited; attach shows the captured output`,
      }
    }
    logFeatureSad('job_respawn', 'exec_output_expired')
    return {
      ok: false,
      alive: false,
      state,
      error: 'Output no longer available — this shell command has exited',
    }
  }
  // A state passed by the caller may be behind the one on disk, which is read
  // again for what the restart takes from it
  if (opts?.knownState) invalidateJobState(jobDir)
  const latest = opts?.knownState
      ? ((await readJobState(jobDir)) ?? state)
      : state,
    latestShort = latest.daemonShort ?? short,
    stopped = await stopJob(latestShort, state)
  // A worker that was running is not replaced while it may still be up
  if (alive && !stopped.confirmed) {
    logEvent('tengu_bg_respawn_unconfirmed_bail', {})
    logFeatureSad('job_respawn', 'job_respawn_kill_unconfirmed')
    return {
      ok: false,
      alive,
      short: latestShort,
      state,
      error:
        stopped.error ??
        "Couldn't stop the previous worker — supervisor may be starting, retry in a moment",
    }
  }
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    if (!(await isJobPresent(latestShort))) break
    await sleep(100)
  }
  const sessionId = latest.resumeSessionId ?? state.sessionId,
    transcriptPath = join(
      getProjectDir(await canonicalizePath(state.cwd)),
      `${sessionId}.jsonl`,
    ),
    hasConversation = await hasConversationMessages(transcriptPath)
  if (!hasConversation) {
    await rm(transcriptPath, { force: true }).catch(() => {})
  }
  // An exec job is rerun with its command
  const execCommand =
      state.template === 'exec' && state.respawnFlags.length === 0
        ? state.intent
        : undefined,
    templateArgs = execCommand
      ? []
      : latest.respawnFlags.length > 0
        ? latest.respawnFlags
        : state.routine
          ? ['--routine', state.routine]
          : state.template !== 'bg'
            ? ['--agent', state.template]
            : [],
    prompt = execCommand
      ? undefined
      : (opts?.initialPrompt ?? (hasConversation ? undefined : state.intent)),
    argv = [
      ...(hasConversation && !execCommand ? ['--resume', sessionId] : []),
      ...templateArgs,
      ...(prompt ? ['--', prompt] : []),
    ],
    reattachEnv = bridgeReattachEnv(
      latest.bridgeSessionId,
      latest.bridgeSessionSeq,
    ),
    startedAt = Date.now(),
    extra =
      execCommand || state.bgIsolation === 'none' || state.providerEnv
        ? {
            ...(execCommand && { intent: execCommand, exec: execCommand }),
            ...(state.bgIsolation === 'none' && {
              bgIsolation: 'none' as const,
            }),
            ...(state.providerEnv && { providerEnv: state.providerEnv }),
          }
        : undefined
  let spawned = await spawnBgSession(
    argv,
    sessionId,
    'fleet',
    state.cwd,
    extra,
    reattachEnv,
    short,
  )
  if (
    !spawned.ok &&
    !spawned.alive &&
    spawned.reason === 'ack_timeout' &&
    Date.now() - startedAt < 2000
  ) {
    logForDebugging(
      `bg: respawn dispatch fast-failed (${Date.now() - startedAt}ms) — retrying once`,
      { level: 'warn' },
    )
    await sleep(500)
    spawned = await spawnBgSession(
      argv,
      sessionId,
      'fleet',
      state.cwd,
      extra,
      reattachEnv,
      short,
    )
  }
  if (!spawned.ok) {
    if (spawned.alive) logFeatureSad('job_respawn', 'already_alive')
    else logFeatureBad('job_respawn', 'job_respawn_spawn_failed')
    return {
      ok: false,
      error: spawned.error,
      alive: spawned.alive ?? false,
      short: spawned.short,
      state,
    }
  }
  logEvent('tengu_bg_agent_action', {
    action: 'respawn' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    agent: state.template as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    wasSettled: isSettledJob(state),
  })
  invalidateJobState(jobDir)
  const current = (await readJobState(jobDir)) ?? latest
  // It crashed while starting: the failure stays on record
  if (current.state === 'failed' && current.updatedAt > latest.updatedAt) {
    logFeatureSad('job_respawn', 'crashed_during_spawn')
    return { ok: true, short: spawned.short, state: current }
  }
  // A prompt to run puts the job back to work
  const base = prompt ? withPendingReply(current, prompt) : current
  // A failed or stopped job, or a rerun command, starts over
  const startsOver =
    latest.state === 'failed' || latest.state === 'stopped' || !!execCommand
  const respawned = {
    ...base,
    // As it was before the previous worker was stopped
    state: startsOver ? ('starting' as const) : latest.state,
    // A bare resume keeps where it was, with nothing in flight
    ...(prompt
      ? { inFlight: undefined }
      : {
          tempo: startsOver ? ('idle' as const) : latest.tempo,
          detail: startsOver ? '' : latest.detail,
          inFlight: { tasks: 0, queued: 0, kinds: [] },
        }),
    ...(hasConversation ? {} : { firstTerminalAt: null }),
    daemonShort: spawned.short,
    updatedAt: new Date().toISOString(),
    backend: 'daemon' as const,
  }
  await writeJobState(jobDir, respawned).catch(logError)
  logFeatureOk('job_respawn')
  return { ok: true, short: spawned.short, state: respawned }
}
