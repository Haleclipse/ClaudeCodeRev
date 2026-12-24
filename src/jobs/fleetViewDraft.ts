// The unsent prompt of the `claude agents` input box, kept per directory as
// `jobs/.draft-<hash>` and dropped after a day.
import { createHash } from 'crypto'
import { mkdir, readdir, readFile, unlink } from 'fs/promises'
import { join } from 'path'
import { z } from 'zod/v4'
import { atomicWriteFile, atomicWriteFileSync } from '../utils/atomicWrite.js'
import { lazySchema } from '../utils/lazySchema.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import { getJobsDir } from './state.js'

const DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000

const draftSchema = lazySchema(() =>
  z.object({ q: z.string(), ts: z.number() }),
)

/** The draft file of a directory. */
function draftPath(key: string): string {
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 8)
  return join(getJobsDir(), `.draft-${hash}`)
}

function serializeDraft(query: string): string {
  return jsonStringify({ q: query, ts: Date.now() })
}

export async function saveDraft(key: string, query: string): Promise<void> {
  try {
    await mkdir(getJobsDir(), { recursive: true })
    await atomicWriteFile(draftPath(key), serializeDraft(query))
  } catch {}
}

/** `saveDraft` for the way out of the process. */
export function saveDraftSync(key: string, query: string): void {
  try {
    atomicWriteFileSync(draftPath(key), serializeDraft(query))
  } catch {}
}

export async function deleteDraft(key: string): Promise<void> {
  await unlink(draftPath(key)).catch(() => {})
}

/** The saved prompt, if it is not empty or too old. */
export async function readDraft(key: string): Promise<string | undefined> {
  let parsed
  try {
    const content = await readFile(draftPath(key), 'utf8')
    parsed = draftSchema().safeParse(jsonParse(content))
  } catch {
    return
  }
  if (!parsed.success) return
  const { q, ts } = parsed.data
  if (!q || Date.now() - ts > DRAFT_MAX_AGE_MS) return
  return q
}

/** Remove the draft files that are too old or unreadable. */
export async function sweepExpiredDrafts(): Promise<void> {
  let names: string[]
  try {
    names = await readdir(getJobsDir())
  } catch {
    return
  }
  const now = Date.now()
  await Promise.all(
    names
      .filter(name => name.startsWith('.draft-'))
      .map(async name => {
        const path = join(getJobsDir(), name)
        try {
          const parsed = draftSchema().safeParse(
            jsonParse(await readFile(path, 'utf8')),
          )
          if (parsed.success && now - parsed.data.ts <= DRAFT_MAX_AGE_MS) return
        } catch {}
        await unlink(path).catch(() => {})
      }),
  )
}
