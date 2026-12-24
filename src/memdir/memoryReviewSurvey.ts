// Memory write survey: a Write or Edit that lands directly in the auto memory
// directory is queued for a timed "Keep / Undo" prompt in the REPL.

import { randomUUID } from 'crypto'
import type { StructuredPatchHunk } from 'diff'
import { readFile, unlink } from 'fs/promises'
import { basename, dirname, sep } from 'path'
import { z } from 'zod/v4'
import { isFeedbackSurveyDisabled } from '../services/analytics/config.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { isPolicyAllowed } from '../services/policyLimits/index.js'
import { atomicWriteFile } from '../utils/atomicWrite.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage, isENOENT } from '../utils/errors.js'
import { parseFrontmatter } from '../utils/frontmatterParser.js'
import { lazySchema } from '../utils/lazySchema.js'
import { countCharInString } from '../utils/stringUtils.js'
import { ENTRYPOINT_NAME } from './memdirConstants.js'
import {
  getAutoMemEntrypoint,
  getAutoMemPath,
  isAutoMemoryEnabled,
} from './paths.js'

/** A memory write waiting for the user to keep or undo it. */
export type MemoryWriteRecord = {
  id: string
  filePath: string
  memoryType: string
  memoryName: string
  isEdit: boolean
  body: string
  afterContent: string
  beforeContent: string | null
  structuredPatch: StructuredPatchHunk[]
  capturedAt: number
}

const CONFIG_KEY = 'tengu_slate_siskin'

const DEFAULT_CONFIG = {
  enabled: false,
  timeoutMs: 8000,
  throttleMs: 30_000,
  summaryLineThreshold: 5,
}

const configSchema = lazySchema(() =>
  z
    .object({
      enabled: z.boolean(),
      timeoutMs: z.number().int().min(1000).max(120_000),
      throttleMs: z.number().int().min(0).max(3_600_000),
      summaryLineThreshold: z.number().int().min(1).max(50),
    })
    .partial(),
)

/** The tengu_slate_siskin config over the defaults. */
export function getMemoryWriteSurveyConfig(): typeof DEFAULT_CONFIG {
  const raw = getFeatureValue_CACHED_MAY_BE_STALE<unknown>(
    CONFIG_KEY,
    DEFAULT_CONFIG,
  )
  const parsed = configSchema().safeParse(raw)
  if (!parsed.success) {
    logForDebugging(
      `[memoryWriteSurvey] ${CONFIG_KEY} failed schema validation; using defaults: ${parsed.error.message}`,
    )
  }
  return { ...DEFAULT_CONFIG, ...(parsed.success ? parsed.data : {}) }
}

// Constant false: when true, the survey skips its gates and its throttle.
export function isMemoryWriteSurveyForced(): boolean {
  return false
}

export function isMemoryWriteSurveyEnabled(): boolean {
  if (isMemoryWriteSurveyForced()) return true
  return (
    getMemoryWriteSurveyConfig().enabled &&
    isAutoMemoryEnabled() &&
    !isFeedbackSurveyDisabled() &&
    isPolicyAllowed('allow_product_feedback')
  )
}

/**
 * The record to queue for a finished write, or null: for subagents, when the
 * survey is off, and for files other than the topic files directly in the auto
 * memory directory.
 */
export function captureMemoryWrite(
  context: { agentId?: string },
  write: {
    filePath: string
    afterContent: string
    beforeContent: string | null
    structuredPatch: StructuredPatchHunk[]
  },
): MemoryWriteRecord | null {
  if (context.agentId) return null
  if (!isMemoryWriteSurveyEnabled()) return null
  if (!isDirectlyInAutoMemDir(write.filePath)) return null
  if (basename(write.filePath) === ENTRYPOINT_NAME) return null
  const { frontmatter, content } = parseFrontmatter(write.afterContent)
  return {
    id: randomUUID(),
    filePath: write.filePath,
    memoryType: String(frontmatter.type ?? '?'),
    memoryName: String(
      frontmatter.name ?? basename(write.filePath).replace(/\.md$/, ''),
    ),
    isEdit: write.beforeContent !== null,
    body: content.trim(),
    afterContent: write.afterContent,
    beforeContent: write.beforeContent,
    structuredPatch: write.structuredPatch,
    capturedAt: Date.now(),
  }
}

/** The queue without the record `id`; the same array when it is not queued. */
export function removeFromMemoryWriteQueue(
  queue: readonly MemoryWriteRecord[],
  id: string,
): readonly MemoryWriteRecord[] {
  if (queue.length === 0) return queue
  const next = queue.filter(record => record.id !== id)
  return next.length === queue.length ? queue : next
}

/** Changed lines of an edit (all hunk lines), or lines of a new memory. */
export function countMemoryWriteLines(record: MemoryWriteRecord): number {
  if (record.isEdit) {
    let total = 0
    for (const hunk of record.structuredPatch) total += hunk.lines.length
    return total
  }
  return record.body === '' ? 0 : countCharInString(record.body, '\n') + 1
}

/** The write as text for the one-sentence summary. */
export function formatMemoryWriteForSummary(record: MemoryWriteRecord): string {
  if (record.isEdit) {
    const lines = [`Edit to ${record.memoryName}:`]
    for (const hunk of record.structuredPatch) {
      lines.push(`@@ -${hunk.oldStart} +${hunk.newStart} @@`)
      for (const line of hunk.lines) lines.push(line)
    }
    return lines.join('\n')
  }
  return `New memory ${record.memoryName}:\n${record.body}`
}

/**
 * Reverts the write: an edit gets its previous content back, a new memory is
 * deleted along with its index line. A file changed since the capture is left
 * alone; failures are only logged.
 */
export async function undoMemoryWrite(
  record: MemoryWriteRecord,
): Promise<void> {
  try {
    let current: string
    try {
      current = await readFile(record.filePath, 'utf8')
    } catch (error) {
      if (isENOENT(error)) return
      throw error
    }
    if (
      normalizeLineEndings(current) !==
      normalizeLineEndings(record.afterContent)
    ) {
      logForDebugging(
        `[memoryWriteSurvey] skip undo for ${record.filePath}: changed since capture`,
      )
      return
    }
    if (record.isEdit && record.beforeContent !== null) {
      await atomicWriteFile(record.filePath, record.beforeContent)
      return
    }
    await unlink(record.filePath)
    await removeMemoryIndexEntry(record.filePath)
  } catch (error) {
    if (!isENOENT(error)) {
      logForDebugging(
        `[memoryWriteSurvey] undo failed for ${record.filePath}: ${errorMessage(error)}`,
      )
    }
  }
}

/** Removes the MEMORY.md lines that link to the file. */
async function removeMemoryIndexEntry(filePath: string): Promise<void> {
  const entrypoint = getAutoMemEntrypoint()
  let index: string
  try {
    index = await readFile(entrypoint, 'utf8')
  } catch (error) {
    if (isENOENT(error)) return
    throw error
  }
  const fileName = basename(filePath)
  const lines = index.split('\n')
  const kept = lines.filter(line => !isIndexLineFor(line, fileName))
  if (kept.length === lines.length) return
  await atomicWriteFile(entrypoint, kept.join('\n'))
}

// Subdirectories of the auto memory directory do not count
function isDirectlyInAutoMemDir(filePath: string): boolean {
  return dirname(filePath) + sep === getAutoMemPath()
}

function normalizeLineEndings(content: string): string {
  return content.includes('\r') ? content.replace(/\r\n/g, '\n') : content
}

/** Whether a MEMORY.md line links to `fileName` or `./fileName`. */
function isIndexLineFor(line: string, fileName: string): boolean {
  const match = line.match(/\]\((?:\.\/)?([^)]+)\)/)
  return match !== null && match[1] === fileName
}
