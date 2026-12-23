import { readFile } from 'fs/promises'
import { basename, join } from 'path'
import { z } from 'zod/v4'
import { logForDebugging } from '../utils/debug.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { isENOENT } from '../utils/errors.js'
import { lazySchema } from '../utils/lazySchema.js'
import { jsonParse } from '../utils/slowOperations.js'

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

const STATE_FILE_NAME = 'state.json'

/** `~/.claude/jobs`, one directory per job. */
export function getJobsDir(): string {
  return join(getClaudeConfigHomeDir(), 'jobs')
}

export function getJobDir(id: string): string {
  return join(getJobsDir(), id)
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
        `[jobs] skipping ${basename(dir)}: state.json schema validation failed \u2014 ${parsed.error.message}`,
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
        `[jobs] skipping ${basename(dir)}: state.json read/parse failed \u2014 ${error instanceof Error ? error.message : String(error)}`,
        { level: 'warn' },
      )
    }
    return null
  }
}

// No reader is visible in this build
let pendingWrite = Promise.resolve()
