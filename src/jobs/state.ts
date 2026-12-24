import { randomBytes } from 'crypto'
import { watch } from 'fs'
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'fs/promises'
import { basename, dirname, join } from 'path'
import { z } from 'zod/v4'
import { logForDebugging } from '../utils/debug.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { getErrnoCode, isENOENT } from '../utils/errors.js'
import { lazySchema } from '../utils/lazySchema.js'
// Keep this import before slowOperations: import order is module init order
import { redactSecrets } from '../services/teamMemorySync/secretScanner.js'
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
      output: z.record(z.string(), z.string()).nullable().default(null),
      children: z
        .array(z.object({ id: z.string(), href: z.string() }))
        .nullable()
        .default(null),
      linkScanOffset: z.number().default(0),
      linkScanPath: z.string().optional(),
      template: z.string(),
      routine: z.string().optional(),
      intent: z.string(),
      initialPrompt: z.string().optional(),
      name: z.string().optional(),
      sessionId: z.string(),
      cliVersion: z.string().optional(),
      cwd: z.string(),
      createdAt: z.string(),
      updatedAt: z.string(),
      firstTerminalAt: z.string().nullable().default(null),
      worktreePath: z.string().optional(),
      worktreeBranch: z.string().optional(),
      worktreeHookBased: z.boolean().optional(),
      originCwd: z.string().optional(),
      backend: z.enum(['daemon', 'peer']).default('daemon'),
      sock: z.string().optional(),
      pid: z.number().optional(),
      sortOrder: z.number().optional(),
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
 * Atomically replace the job's state.json. `pinned` and `sortOrder` are stored
 * in their own files and are not written here.
 */
export async function writeJobState(
  dir: string,
  record: JobState,
): Promise<void> {
  const { pinned, sortOrder, ...persisted } = record
  const path = join(dir, STATE_FILE_NAME)
  const tmpPath = join(
    dirname(path),
    `.${basename(path)}.tmp.${randomBytes(4).toString('hex')}`,
  )
  try {
    await writeFile(tmpPath, jsonStringify(persisted, null, 2), {
      encoding: 'utf-8',
    })
    try {
      await rename(tmpPath, path)
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'EPERM' || code === 'EEXIST' || code === 'EXDEV') {
        await copyFile(tmpPath, path)
        await rm(tmpPath, { force: true }).catch(() => {})
      } else {
        throw error
      }
    }
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Read the state record from the job directory `dir`. A numeric `order` file
 * next to `state.json` overrides `sortOrder`. Returns null if `state.json`
 * cannot be read or does not parse.
 */
export async function readJobState(dir: string) {
  try {
    const [raw, order] = await Promise.all([
      readFile(join(dir, STATE_FILE_NAME), 'utf-8'),
      readFile(join(dir, 'order'), 'utf-8').catch(() => null),
    ])
    const parsed = sessionStateRecordSchema().safeParse(jsonParse(raw))
    if (!parsed.success) {
      logForDebugging(
        `[jobs] skipping ${basename(dir)}: state.json schema validation failed — ${parsed.error.message}`,
        { level: 'warn' },
      )
      return null
    }
    const sortOrder = order !== null ? Number(order) : undefined
    let record = parsed.data
    if (Number.isFinite(sortOrder)) record = { ...record, sortOrder }
    return record
  } catch (error) {
    if (!isENOENT(error)) {
      logForDebugging(
        `[jobs] skipping ${basename(dir)}: state.json read/parse failed — ${error instanceof Error ? error.message : String(error)}`,
        { level: 'warn' },
      )
    }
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
  await writePinnedJobIds(ids).catch(() => {})
  return ids
}

async function writePinnedJobIds(ids: Set<string>): Promise<void> {
  const path = getPinsPath()
  await mkdir(dirname(path), { recursive: true })
  const tmpPath = join(
    dirname(path),
    `.pins.json.tmp.${randomBytes(4).toString('hex')}`,
  )
  try {
    await writeFile(tmpPath, jsonStringify([...ids], null, 2), {
      encoding: 'utf-8',
    })
    try {
      await rename(tmpPath, path)
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'EPERM' || code === 'EEXIST' || code === 'EXDEV') {
        await copyFile(tmpPath, path)
        await rm(tmpPath, { force: true }).catch(() => {})
      } else {
        throw error
      }
    }
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}

/** Set the `name` of the job that belongs to this session, if there is one. */
export async function renameJobForSession(
  sessionId: string,
  name: string,
): Promise<void> {
  const dir = getJobDir(sessionId.slice(0, 8)),
    job = await readJobState(dir)
  if (!job || job.sessionId !== sessionId || job.name === name) return
  // Read again right before writing
  const latest = (await readJobState(dir)) ?? job
  if (latest.sessionId !== sessionId || latest.name === name) return
  await writeJobState(dir, {
    ...latest,
    name,
    updatedAt: new Date().toISOString(),
  }).catch(() => {})
}

export async function writeJobOrder(dir: string, order: number): Promise<void> {
  await writeFile(join(dir, 'order'), String(order), 'utf-8')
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
  intent: string
  name?: string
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
    intent: opts.intent,
    name: opts.name,
    initialPrompt: opts.template.initialPrompt,
    sessionId: opts.sessionId,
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
