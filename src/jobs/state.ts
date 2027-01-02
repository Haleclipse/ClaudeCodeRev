import { mkdir, readdir, readFile, stat, writeFile } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { z } from 'zod/v4'
import { getSessionId } from '../bootstrap/state.js'
import type { BgWorkerRecord } from '../daemon/bgWorker.js'
import { logEvent } from '../services/analytics/index.js'
import { atomicWriteFile } from '../utils/atomicWrite.js'
import { logForDebugging } from '../utils/debug.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { getErrnoCode, isENOENT } from '../utils/errors.js'
import { lazySchema } from '../utils/lazySchema.js'
import { lock } from '../utils/lockfile.js'
import { logError } from '../utils/log.js'
import { redact } from '../utils/redact.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'

/**
 * Persisted session state record. `needs_you` is folded into `tempo`
 * (blocked / idle) when `tempo` is absent.
 */
export const sessionStateRecordSchema = lazySchema(() =>
  z
    .object({
      state: z.string(),
      detail: z.string(),
      tempo: z.enum(['active', 'idle', 'blocked']).optional(),
      inFlight: z
        .object({
          tasks: z.number(),
          queued: z.number(),
          kinds: z.array(z.string()),
        })
        .optional(),
      needs_you: z.boolean().optional(),
      needs: z.string().optional(),
      // The questions a blocked job is asking, with their choices
      block: z
        .object({
          questions: z.array(
            z.object({
              question: z.string(),
              options: z.array(
                z.object({ label: z.string(), description: z.string() }),
              ),
            }),
          ),
        })
        .optional(),
      // A reply offered for a blocked job
      suggestedReply: z.string().optional(),
      output: z.record(z.string(), z.string()).nullable().default(null),
      children: z
        .array(
          z.object({
            id: z.string(),
            href: z.string(),
            kind: z.enum(['pr', 'frame']).optional(),
          }),
        )
        .nullable()
        .default(null),
      linkScanOffset: z.number().default(0),
      linkScanPath: z.string().optional(),
      template: z.string(),
      routine: z.string().optional(),
      respawnFlags: z.array(z.string()).default([]),
      bgIsolation: z.enum(['none', 'worktree']).optional(),
      providerEnv: z.record(z.string(), z.string()).optional(),
      intent: z.string(),
      initialPrompt: z.string().optional(),
      name: z.string().optional(),
      nameSource: z.enum(['user', 'auto']).optional(),
      color: z.string().optional(),
      sessionId: z.string(),
      resumeSessionId: z.string().optional(),
      // The daemon's short id of the job's worker
      daemonShort: z.string().optional(),
      cliVersion: z.string().optional(),
      cwd: z.string(),
      createdAt: z.string(),
      updatedAt: z.string(),
      firstTerminalAt: z.string().nullable().default(null),
      worktreePath: z.string().optional(),
      worktreeBranch: z.string().optional(),
      worktreeHookBased: z.boolean().optional(),
      originCwd: z.string().optional(),
      bridgeSessionId: z.string().optional(),
      bridgeSessionSeq: z.number().optional(),
      backend: z.enum(['daemon', 'peer']).catch('daemon').default('daemon'),
      sock: z.string().optional(),
      pid: z.number().optional(),
      sortOrder: z.number().optional(),
      stateSortOrder: z.number().optional(),
      pinned: z.boolean().optional(),
    })
    .transform(({ needs_you, ...rest }) => ({
      ...rest,
      tempo: rest.tempo ?? (needs_you ? 'blocked' : 'idle'),
    })),
)

export type JobState = z.infer<ReturnType<typeof sessionStateRecordSchema>>

const STATE_FILE_NAME = 'state.json'

/** `~/.claude/jobs`, one directory per job. */
export function getJobsDir(): string {
  return join(getClaudeConfigHomeDir(), 'jobs')
}

export function getJobDir(id: string): string {
  return join(getJobsDir(), id)
}

/**
 * The id of this process's job: the name of the `CLAUDE_JOB_DIR` directory,
 * else the first 8 characters of the session id.
 */
export function getJobShortId(): string {
  const jobDir = process.env.CLAUDE_JOB_DIR
  if (jobDir) return basename(jobDir)
  return getSessionId().slice(0, 8)
}

/**
 * Call `onChange` once when the job's state.json changes: its mtime is read
 * every 200ms (-1 while unreadable) and the first reading is the baseline. The
 * poll ends after the change, or after 10 seconds. Returns a function that
 * stops it.
 */
export function watchJobState(id: string, onChange: () => void): () => void {
  const statePath = join(getJobDir(id), STATE_FILE_NAME)
  let closed = false
  let baseline = Number.NaN

  function check(mtimeMs: number): void {
    if (closed) return
    if (Number.isNaN(baseline)) {
      baseline = mtimeMs
      return
    }
    if (mtimeMs === baseline) return
    close()
    onChange()
  }

  function poll(): void {
    stat(statePath).then(
      info => check(info.mtimeMs),
      () => check(-1),
    )
  }
  poll()

  const interval = setInterval(poll, 200)
  const timer = setTimeout(close, 10_000)

  function close(): void {
    if (closed) return
    closed = true
    clearInterval(interval)
    clearTimeout(timer)
  }

  return close
}

/**
 * Atomically replace the job's state.json. `pinned`, `sortOrder` and
 * `stateSortOrder` are stored in their own files and are not written here.
 */
export async function writeJobState(
  dir: string,
  record: JobState,
): Promise<void> {
  const { pinned, sortOrder, stateSortOrder, ...persisted } = record
  await atomicWriteFile(
    join(dir, STATE_FILE_NAME),
    jsonStringify(persisted, null, 2),
  )
  invalidateJobState(dir)
}

/**
 * Environment that lets a restarted worker take up the Remote Control session
 * of its job again.
 */
export function bridgeReattachEnv(
  sessionId: string | undefined,
  sequence: number | undefined,
): Record<string, string> | undefined {
  if (!sessionId) return
  const env: Record<string, string> = {
    CLAUDE_BRIDGE_REATTACH_SESSION: sessionId,
  }
  if (sequence !== undefined && sequence > 0) {
    env.CLAUDE_BRIDGE_REATTACH_SEQ = String(sequence)
  }
  return env
}

// Records by job directory, with the modification times they were read at
const stateCache = new Map<
  string,
  { mtimeKey: string; state: JobState | null }
>()

/** Forget the cached record of a job directory. */
export function invalidateJobState(dir: string): void {
  stateCache.delete(dir)
}

/**
 * Read the state record from the job directory `dir`. A numeric `order` or
 * `stateOrder` file next to `state.json` overrides `sortOrder` or
 * `stateSortOrder`. Returns null if `state.json` cannot be read or does not
 * parse. The result is cached until one of the three files changes.
 */
export async function readJobState(dir: string) {
  const statePath = join(dir, STATE_FILE_NAME),
    orderPath = join(dir, 'order'),
    stateOrderPath = join(dir, 'stateOrder')
  let mtimeKey: string
  try {
    const [stateTime, orderTime, stateOrderTime] = await Promise.all([
      stat(statePath).then(stats => stats.mtimeMs),
      stat(orderPath).then(
        stats => stats.mtimeMs,
        () => 0,
      ),
      stat(stateOrderPath).then(
        stats => stats.mtimeMs,
        () => 0,
      ),
    ])
    mtimeKey = `${stateTime}:${orderTime}:${stateOrderTime}`
  } catch (error) {
    if (!isENOENT(error)) {
      logForDebugging(
        `[jobs] skipping ${basename(dir)}: state.json stat failed — ${error instanceof Error ? error.message : String(error)}`,
        { level: 'warn' },
      )
    }
    stateCache.delete(dir)
    return null
  }
  const cached = stateCache.get(dir)
  if (cached?.mtimeKey === mtimeKey) return cached.state
  try {
    const [raw, order, stateOrder] = await Promise.all([
        readFile(statePath, 'utf-8'),
        readFile(orderPath, 'utf-8').catch(() => null),
        readFile(stateOrderPath, 'utf-8').catch(() => null),
      ]),
      parsed = sessionStateRecordSchema().safeParse(jsonParse(raw))
    if (!parsed.success) {
      logForDebugging(
        `[jobs] skipping ${basename(dir)}: state.json schema validation failed — ${parsed.error.message}`,
        { level: 'warn' },
      )
      stateCache.set(dir, { mtimeKey, state: null })
      return null
    }
    const sortOrder = order !== null ? Number(order) : undefined,
      stateSortOrder = stateOrder !== null ? Number(stateOrder) : undefined
    let record = parsed.data
    if (Number.isFinite(sortOrder)) record = { ...record, sortOrder }
    if (Number.isFinite(stateSortOrder)) record = { ...record, stateSortOrder }
    if (stateCache.size > 1000) stateCache.clear()
    stateCache.set(dir, { mtimeKey, state: record })
    return record
  } catch (error) {
    if (!isENOENT(error)) {
      logForDebugging(
        `[jobs] skipping ${basename(dir)}: state.json read/parse failed — ${error instanceof Error ? error.message : String(error)}`,
        { level: 'warn' },
      )
    }
    stateCache.delete(dir)
    return null
  }
}

// Serializes changes to pins.json
let pendingWrite = Promise.resolve()

/** How long a new job may be missing from the live ids before it counts as failed. */
const ORPHAN_GRACE_MS = 5000

/** `detail` of a job record created without one. */
export const STARTING_DETAIL = 'starting…'

export function getPinsPath(): string {
  return join(getJobsDir(), 'pins.json')
}

/** The pinned job ids. Built from the per-job `pinned` files if absent. */
export async function readPinnedJobIds(): Promise<Set<string>> {
  try {
    const raw = await readFile(getPinsPath(), 'utf-8'),
      ids = jsonParse(raw)
    if (!Array.isArray(ids)) return new Set<string>()
    return new Set<string>(ids.filter(id => typeof id === 'string'))
  } catch (error) {
    if (isENOENT(error)) return migrateLegacyPins()
    return new Set<string>()
  }
}

async function migrateLegacyPins(): Promise<Set<string>> {
  let entries
  try {
    entries = await readdir(getJobsDir(), { withFileTypes: true })
  } catch {
    return new Set<string>()
  }
  const jobsDir = getJobsDir()
  const pinned: string[] = []
  await Promise.all(
    entries
      .filter(entry => entry.isDirectory())
      .map(entry =>
        readFile(join(jobsDir, entry.name, 'pinned'), 'utf-8').then(
          () => pinned.push(entry.name),
          () => {},
        ),
      ),
  )
  const ids = new Set(pinned)
  await writePinnedJobIds(ids).catch(error => {
    if (!isENOENT(error)) logError(error)
  })
  return ids
}

async function writePinnedJobIds(ids: Set<string>): Promise<void> {
  const path = getPinsPath()
  await mkdir(dirname(path), { recursive: true })
  await atomicWriteFile(path, jsonStringify([...ids], null, 2))
}

/**
 * Set the `name` of the job that belongs to this session, if there is one. A
 * name from an automatic source does not replace one the job has. Returns false
 * when there is no such job or it could not be written.
 */
export async function renameJobForSession(
  sessionId: string,
  name: string,
  source: 'user' | 'auto',
): Promise<boolean> {
  const isCurrent = sessionId === getSessionId(),
    dir = getJobDir(isCurrent ? getJobShortId() : sessionId.slice(0, 8)),
    job = await readJobState(dir)
  if (!job || (!isCurrent && job.sessionId !== sessionId)) return false
  if (job.name === name) return true
  // Read again right before writing
  invalidateJobState(dir)
  const latest = (await readJobState(dir)) ?? job
  if (!isCurrent && latest.sessionId !== sessionId) return false
  if (latest.name === name || (source === 'auto' && latest.name)) return true
  return writeJobState(dir, {
    ...latest,
    name,
    nameSource: source,
    updatedAt: new Date().toISOString(),
  }).then(
    () => true,
    error => {
      if (!isENOENT(error)) logError(error)
      return false
    },
  )
}

/**
 * Set or clear the color of the job that belongs to this session, if there is
 * one. Returns false when there is no such job or it could not be written.
 */
export async function setJobColor(
  sessionId: string,
  color: string | undefined,
): Promise<boolean> {
  const isCurrent = sessionId === getSessionId(),
    dir = getJobDir(isCurrent ? getJobShortId() : sessionId.slice(0, 8)),
    job = await readJobState(dir)
  if (!job || (!isCurrent && job.sessionId !== sessionId)) return false
  if (job.color === color) return true
  // Read again right before writing
  invalidateJobState(dir)
  const latest = (await readJobState(dir)) ?? job
  if (!isCurrent && latest.sessionId !== sessionId) return false
  if (latest.color === color) return true
  return writeJobState(dir, {
    ...latest,
    color,
    updatedAt: new Date().toISOString(),
  }).then(
    () => true,
    error => {
      if (!isENOENT(error)) logError(error)
      return false
    },
  )
}

/**
 * Replace `flag` (or one of its `aliases`) and its value in this job's respawn
 * flags with `flag value`; a `null` value only removes them. Only a background
 * session writes them.
 */
export async function setRespawnFlag(
  flag: string,
  aliases: string[],
  value: string | null,
): Promise<void> {
  const dir = process.env.CLAUDE_JOB_DIR
  if (!dir || process.env.CLAUDE_CODE_SESSION_KIND !== 'bg') return
  invalidateJobState(dir)
  const job = await readJobState(dir)
  if (!job?.respawnFlags) return
  const names = [flag, ...aliases]
  const withFlagSet = (flags: string[]): string[] => {
    const kept: string[] = []
    for (let i = 0; i < flags.length; i++) {
      const arg = flags[i]!
      if (names.some(n => arg === n || arg.startsWith(`${n}=`))) {
        if (arg.indexOf('=') === -1 && flags[i + 1] !== undefined) i++
        continue
      }
      kept.push(arg)
    }
    return value === null ? kept : [...kept, flag, value]
  }
  const respawnFlags = withFlagSet(job.respawnFlags)
  if (
    respawnFlags.length === job.respawnFlags.length &&
    respawnFlags.every((arg, i) => arg === job.respawnFlags[i])
  )
    return
  // Read again right before writing, and apply the change to those flags
  invalidateJobState(dir)
  const latest = (await readJobState(dir)) ?? job
  await writeJobState(dir, {
    ...latest,
    respawnFlags: withFlagSet(latest.respawnFlags ?? job.respawnFlags),
    updatedAt: new Date().toISOString(),
  }).catch(error => {
    if (!isENOENT(error)) logError(error)
  })
}

/**
 * Append `flag value` to this job's respawn flags unless that pair is there.
 * Only a background session writes them.
 */
export async function addRespawnFlag(
  flag: string,
  value: string,
): Promise<void> {
  const dir = process.env.CLAUDE_JOB_DIR
  if (!dir || process.env.CLAUDE_CODE_SESSION_KIND !== 'bg') return
  invalidateJobState(dir)
  const job = await readJobState(dir)
  if (!job?.respawnFlags) return
  for (let i = 0; i < job.respawnFlags.length - 1; i++)
    if (job.respawnFlags[i] === flag && job.respawnFlags[i + 1] === value) return
  // Read again right before writing
  invalidateJobState(dir)
  const latest = (await readJobState(dir)) ?? job
  await writeJobState(dir, {
    ...latest,
    respawnFlags: [...(latest.respawnFlags ?? []), flag, value],
    updatedAt: new Date().toISOString(),
  }).catch(error => {
    if (!isENOENT(error)) logError(error)
  })
}

export async function writeJobOrder(dir: string, order: number): Promise<void> {
  await writeFile(join(dir, 'order'), String(order), 'utf-8')
  invalidateJobState(dir)
}

/** The position of a job within its state group. */
export async function writeJobStateOrder(
  dir: string,
  order: number,
): Promise<void> {
  await writeFile(join(dir, 'stateOrder'), String(order), 'utf-8')
  invalidateJobState(dir)
}

/** Run `write` while holding the lock on the jobs' order files. */
export async function withJobOrderLock<T>(write: () => Promise<T>): Promise<T> {
  const path = join(getJobsDir(), '.order')
  await mkdir(getJobsDir(), { recursive: true })
  await using _release = await lock(path, {
    realpath: false,
    stale: 5000,
    retries: { retries: 5, minTimeout: 20 },
    onCompromised: error =>
      logForDebugging(
        `jobs/.order lock compromised (likely process suspend or slow fs): ${error}`,
        { level: 'error' },
      ),
  })
  return await write()
}

export function setJobPinned(id: string, pinned: boolean): Promise<void> {
  const write = pendingWrite.then(async () => {
    const path = getPinsPath()
    await mkdir(dirname(path), { recursive: true })
    await using _release = await lock(path, {
      realpath: false,
      stale: 5000,
      retries: { retries: 5, minTimeout: 20 },
      onCompromised: error =>
        logForDebugging(
          `pins.json lock compromised (likely process suspend or slow fs): ${error}`,
          { level: 'error' },
        ),
    })
    const ids = await readPinnedJobIds()
    if (pinned ? ids.has(id) : !ids.has(id)) return
    if (pinned) ids.add(id)
    else ids.delete(id)
    await writePinnedJobIds(ids)
  })
  pendingWrite = write.catch(() => {})
  return write
}

/**
 * Every job under the jobs directory, with its pin flag. With `liveIds`, jobs
 * that are not settled and not in the set are reported as failed.
 */
export async function listJobs(liveIds?: ReadonlySet<string>) {
  let entries
  try {
    entries = await readdir(getJobsDir(), { withFileTypes: true })
  } catch {
    return []
  }
  const [pinnedIds, found] = await Promise.all([
      readPinnedJobIds(),
      Promise.all(
        entries
          .filter(entry => entry.isDirectory())
          .map(async entry => {
            const state = await readJobState(join(getJobsDir(), entry.name))
            return state ? { id: entry.name, state } : null
          }),
      ),
    ]),
    jobs = found
      .filter(job => job !== null)
      .map(job =>
        pinnedIds.has(job.id)
          ? { ...job, state: { ...job.state, pinned: true } }
          : job,
      )
  return liveIds ? failOrphanedJobs(jobs, liveIds) : jobs
}

/** Only the returned records change; nothing is written. */
export function failOrphanedJobs(
  jobs: { id: string; state: JobState }[],
  liveIds: ReadonlySet<string>,
): { id: string; state: JobState }[] {
  const now = Date.now()
  return jobs.map(job => {
    if (isSettledJob(job.state)) return job
    if (liveIds.has(job.id)) return job
    if (now - Date.parse(job.state.createdAt) < ORPHAN_GRACE_MS) return job
    return { ...job, state: toFailedJob(job.state) }
  })
}

export function toFailedJob(record: JobState): JobState {
  // A job waiting on the user stays blocked, unless it is an exec job
  if (record.state === 'blocked' && !isExecJob(record)) {
    return { ...record, tempo: 'blocked', inFlight: undefined }
  }
  return {
    ...record,
    state: 'failed',
    tempo: 'idle',
    needs: undefined,
    block: undefined,
    inFlight: undefined,
    detail: record.detail.replace(/; respawning$/, ''),
  }
}

/** The record of a newly dispatched job. */
export function createJobRecord(opts: {
  template: {
    name: string
    description?: string
    initialPrompt?: string
    color?: string
  }
  routine?: string
  respawnFlags?: string[]
  bgIsolation?: JobState['bgIsolation']
  providerEnv?: Record<string, string>
  intent: string
  name?: string
  nameSource?: JobState['nameSource']
  detail?: string
  tempo?: JobState['tempo']
  needs?: string
  sessionId: string
  cwd: string
  worktreePath?: string
  worktreeBranch?: string
  worktreeHookBased?: boolean
  originCwd?: string
}): JobState {
  const now = new Date().toISOString()
  return {
    state: 'working',
    detail:
      opts.detail !== undefined ? redact(opts.detail) : STARTING_DETAIL,
    tempo: opts.tempo ?? 'active',
    needs: opts.needs,
    output: null,
    children: null,
    linkScanOffset: 0,
    template: opts.template.name,
    routine: opts.routine,
    respawnFlags: opts.respawnFlags ?? [],
    bgIsolation: opts.bgIsolation,
    providerEnv: opts.providerEnv,
    intent: opts.intent,
    name: opts.name,
    nameSource: opts.nameSource,
    color: opts.template.color,
    initialPrompt: opts.template.initialPrompt,
    sessionId: opts.sessionId,
    resumeSessionId: opts.sessionId,
    daemonShort: opts.sessionId.slice(0, 8),
    cwd: opts.cwd,
    createdAt: now,
    updatedAt: now,
    firstTerminalAt: null,
    worktreePath: opts.worktreePath,
    worktreeBranch: opts.worktreeBranch,
    worktreeHookBased: opts.worktreeHookBased,
    originCwd: opts.originCwd,
    backend: 'daemon',
  }
}

/**
 * Write a state.json for each running daemon job that has no record in `jobs`
 * (spares and jobs on their way out excepted) and add it to the list. An
 * existing file is left as it is.
 */
export function adoptRosterOrphans(
  jobs: { id: string; state: JobState }[],
  records: (BgWorkerRecord & { source?: string; dying?: boolean })[],
): { id: string; state: JobState }[] {
  if (records.length === 0) return jobs
  const known = new Set(jobs.map(job => job.id)),
    orphans = records.filter(
      record =>
        !known.has(record.short) && record.source !== 'spare' && !record.dying,
    )
  if (orphans.length === 0) return jobs
  const adopted = orphans.map(orphan => {
    const state = createJobRecord({
        template: { name: orphan.agent ?? 'bg', description: '' },
        routine: orphan.routine,
        intent: orphan.intent,
        name: orphan.name,
        detail: orphan.detail,
        sessionId: orphan.sessionId,
        cwd: orphan.cwd,
        worktreePath: orphan.worktreePath,
      }),
      dir = getJobDir(orphan.short)
    void mkdir(dir, { recursive: true })
      .then(() =>
        writeFile(join(dir, 'state.json'), JSON.stringify(state), {
          flag: 'wx',
        }),
      )
      .then(() => logEvent('tengu_bg_roster_orphan_adopted', {}))
      .catch(error => {
        if (getErrnoCode(error) !== 'EEXIST') logError(error)
      })
    return { id: orphan.short, state }
  })
  return [...jobs, ...adopted]
}

export function jobOutcome(
  state: string,
): 'success' | 'failure' | 'stopped' | null {
  if (state === 'done') return 'success'
  if (state === 'failed') return 'failure'
  if (state === 'stopped') return 'stopped'
  return null
}

export function isTerminalJobState(state: string): boolean {
  return jobOutcome(state) !== null
}

/** Terminal and no longer active. */
export function isSettledJob(record: {
  state: string
  tempo?: string
}): boolean {
  return isTerminalJobState(record.state) && record.tempo !== 'active'
}

/** A job that runs a shell command (`--exec`) instead of a claude session. */
export function isExecJob(record: {
  template: string
  respawnFlags: string[]
}): boolean {
  return record.template === 'exec' && record.respawnFlags.length === 0
}

/**
 * Record the end of a session's job as `state`, unless it has already settled.
 * The supervisor records failed for a worker it finds gone and for a session it
 * reaps from a roster gap; a blocked job is not marked failed unless it is an
 * exec job, and a failed job keeps its detail, with `reason` when it has none.
 * `daemon stop` records stopped for the sessions it reaps, after trying to kill
 * them and whether or not that succeeded; the detail is then "stopped".
 */
export function settleJob(
  short: string,
  state: 'failed' | 'stopped',
  reason: string,
): Promise<void> {
  const jobDir = getJobDir(short)
  return readJobState(jobDir)
    .then(current => {
      if (
        !current ||
        isSettledJob(current) ||
        (state === 'failed' &&
          current.state === 'blocked' &&
          !isExecJob(current))
      ) {
        return
      }
      const now = new Date().toISOString()
      return writeJobState(jobDir, {
        ...current,
        state,
        detail:
          state === 'stopped'
            ? 'stopped'
            : (current.detail || reason).replace(/; respawning$/, ''),
        tempo: 'idle',
        inFlight: undefined,
        needs: undefined,
        updatedAt: now,
        firstTerminalAt: current.firstTerminalAt ?? now,
      })
    })
    .catch(error => logError(error))
}
