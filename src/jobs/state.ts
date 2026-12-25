import { type FSWatcher, watch } from 'fs'
import { mkdir, readdir, readFile, writeFile } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { z } from 'zod/v4'
import { getSessionId } from '../bootstrap/state.js'
import { atomicWriteFile } from '../utils/atomicWrite.js'
import { logForDebugging } from '../utils/debug.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { isENOENT } from '../utils/errors.js'
import { lazySchema } from '../utils/lazySchema.js'
import { logError } from '../utils/log.js'
// Keep this import before slowOperations: import order is module init order
import { redactSecrets } from '../services/teamMemorySync/secretScanner.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import { textBefore } from '../utils/stringUtils.js'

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
      intent: z.string(),
      initialPrompt: z.string().optional(),
      name: z.string().optional(),
      nameSource: z.enum(['user', 'auto']).optional(),
      sessionId: z.string(),
      resumeSessionId: z.string().optional(),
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
 * Call `onChange` once when the job's state.json changes. The watcher closes
 * itself after that, or after 10 seconds. Returns a function that closes it.
 */
export function watchJobState(id: string, onChange: () => void): () => void {
  try {
    const watcher = watch(getJobDir(id), (_event, filename) => {
      if (filename && filename !== STATE_FILE_NAME) return
      close()
      onChange()
    })
    const timer = setTimeout(close, 10_000)
    let closed = false
    function close(): void {
      if (closed) return
      closed = true
      clearTimeout(timer)
      try {
        watcher.close()
      } catch {}
    }
    watcher.on('error', close)
    return close
  } catch {
    return () => {}
  }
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

// Records of the direct subdirectories of the jobs directory, including the
// ones that could not be read; a watcher on that directory drops entries
const stateCache = new Map<string, JobState | null>()
let jobsWatcher: FSWatcher | null = null
let watchedJobsDir: string | null = null
let cacheDisabled = false

/** (Re)start the watcher when the jobs directory is not the watched one. */
function watchJobsDir(): void {
  const jobsDir = getJobsDir()
  if (watchedJobsDir === jobsDir) return
  try {
    jobsWatcher?.close()
  } catch {}
  jobsWatcher = null
  stateCache.clear()
  cacheDisabled = false
  watchedJobsDir = jobsDir
  try {
    jobsWatcher = watch(jobsDir, { recursive: true }, (_event, filename) => {
      if (!filename) return
      const name = textBefore(textBefore(filename, '\\'), '/')
      stateCache.delete(join(jobsDir, name))
    })
    jobsWatcher.on('error', () => {
      cacheDisabled = true
      stateCache.clear()
    })
    jobsWatcher.unref?.()
  } catch {
    cacheDisabled = true
  }
}

/** Forget the cached record of a job directory. */
export function invalidateJobState(dir: string): void {
  stateCache.delete(dir)
}

/**
 * Read the state record from the job directory `dir`. A numeric `order` or
 * `stateOrder` file next to `state.json` overrides `sortOrder` or
 * `stateSortOrder`. Returns null if `state.json` cannot be read or does not
 * parse. The result of a job under the jobs directory is cached.
 */
export async function readJobState(dir: string) {
  watchJobsDir()
  const cacheable = !cacheDisabled && dirname(dir) === watchedJobsDir
  if (cacheable && stateCache.has(dir)) return stateCache.get(dir) ?? null
  try {
    const [raw, order, stateOrder] = await Promise.all([
      readFile(join(dir, STATE_FILE_NAME), 'utf-8'),
      readFile(join(dir, 'order'), 'utf-8').catch(() => null),
      readFile(join(dir, 'stateOrder'), 'utf-8').catch(() => null),
    ])
    const parsed = sessionStateRecordSchema().safeParse(jsonParse(raw))
    if (!parsed.success) {
      logForDebugging(
        `[jobs] skipping ${basename(dir)}: state.json schema validation failed — ${parsed.error.message}`,
        { level: 'warn' },
      )
      if (cacheable) stateCache.set(dir, null)
      return null
    }
    const sortOrder = order !== null ? Number(order) : undefined
    const stateSortOrder =
      stateOrder !== null ? Number(stateOrder) : undefined
    let record = parsed.data
    if (Number.isFinite(sortOrder)) record = { ...record, sortOrder }
    if (Number.isFinite(stateSortOrder)) record = { ...record, stateSortOrder }
    if (cacheable) {
      if (stateCache.size > 1000) stateCache.clear()
      stateCache.set(dir, record)
    }
    return record
  } catch (error) {
    if (!isENOENT(error)) {
      logForDebugging(
        `[jobs] skipping ${basename(dir)}: state.json read/parse failed — ${error instanceof Error ? error.message : String(error)}`,
        { level: 'warn' },
      )
    }
    if (cacheable) stateCache.set(dir, null)
    return null
  }
}

// Serializes changes to pins.json
let pendingWrite = Promise.resolve()

/** How long a new job may be missing from the live ids before it counts as failed. */
const ORPHAN_GRACE_MS = 5000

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
 * Replace `flag` (or one of its `aliases`) and its value in this job's respawn
 * flags with `flag value`; a `null` value only removes them.
 */
export async function setRespawnFlag(
  flag: string,
  aliases: string[],
  value: string | null,
): Promise<void> {
  const dir = process.env.CLAUDE_JOB_DIR
  if (!dir) return
  invalidateJobState(dir)
  const job = await readJobState(dir)
  if (!job?.respawnFlags) return
  const names = [flag, ...aliases],
    kept: string[] = []
  for (let i = 0; i < job.respawnFlags.length; i++) {
    const arg = job.respawnFlags[i]!
    if (names.some(n => arg === n || arg.startsWith(`${n}=`))) {
      if (arg.indexOf('=') === -1 && job.respawnFlags[i + 1] !== undefined) i++
      continue
    }
    kept.push(arg)
  }
  const respawnFlags = value === null ? kept : [...kept, flag, value]
  if (
    respawnFlags.length === job.respawnFlags.length &&
    respawnFlags.every((arg, i) => arg === job.respawnFlags[i])
  )
    return
  await writeJobState(dir, {
    ...job,
    respawnFlags,
    updatedAt: new Date().toISOString(),
  }).catch(error => {
    if (!isENOENT(error)) logError(error)
  })
}

/** Append `flag value` to this job's respawn flags unless that pair is there. */
export async function addRespawnFlag(
  flag: string,
  value: string,
): Promise<void> {
  const dir = process.env.CLAUDE_JOB_DIR
  if (!dir) return
  invalidateJobState(dir)
  const job = await readJobState(dir)
  if (!job?.respawnFlags) return
  for (let i = 0; i < job.respawnFlags.length - 1; i++)
    if (job.respawnFlags[i] === flag && job.respawnFlags[i + 1] === value) return
  await writeJobState(dir, {
    ...job,
    respawnFlags: [...job.respawnFlags, flag, value],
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

export function setJobPinned(id: string, pinned: boolean): Promise<void> {
  const write = pendingWrite.then(async () => {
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
  // A job waiting on the user stays blocked
  if (record.state === 'blocked') {
    return { ...record, tempo: 'blocked', inFlight: undefined }
  }
  return {
    ...record,
    state: 'failed',
    tempo: 'idle',
    needs: undefined,
    inFlight: undefined,
    detail: record.detail.replace(/; respawning$/, ''),
  }
}

/** The record of a newly dispatched job. */
export function createJobRecord(opts: {
  template: { name: string; description?: string; initialPrompt?: string }
  routine?: string
  respawnFlags?: string[]
  intent: string
  name?: string
  nameSource?: JobState['nameSource']
  detail?: string
  tempo?: JobState['tempo']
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
      opts.detail !== undefined
        ? redactSecrets(opts.detail)
        : 'starting…',
    tempo: opts.tempo ?? 'active',
    output: null,
    children: null,
    linkScanOffset: 0,
    template: opts.template.name,
    routine: opts.routine,
    respawnFlags: opts.respawnFlags ?? [],
    intent: opts.intent,
    name: opts.name,
    nameSource: opts.nameSource,
    initialPrompt: opts.template.initialPrompt,
    sessionId: opts.sessionId,
    resumeSessionId: opts.sessionId,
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
