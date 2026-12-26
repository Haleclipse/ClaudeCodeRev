// Memory write survey: a Write or Edit that lands directly in the auto memory
// directory is queued for a timed "Keep / Undo" prompt in the REPL.

import { randomUUID } from 'crypto'
import type { StructuredPatchHunk } from 'diff'
import { readFile, unlink } from 'fs/promises'
import { basename, dirname, sep } from 'path'
import { z } from 'zod/v4'
import { countWrappedRows } from '../ink/countWrappedRows.js'
import { wrapAnsi } from '../ink/wrapAnsi.js'
import { isFeedbackSurveyDisabled } from '../services/analytics/config.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { isPolicyAllowed } from '../services/policyLimits/index.js'
import { atomicWriteFile } from '../utils/atomicWrite.js'
import { logForDebugging } from '../utils/debug.js'
// Side-effect import; no visible usage.
import '../utils/envUtils.js'
import { errorMessage, isENOENT } from '../utils/errors.js'
import { parseFrontmatter } from '../utils/frontmatterParser.js'
import { lazySchema } from '../utils/lazySchema.js'
import sliceAnsi from '../utils/sliceAnsi.js'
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

// Columns of the diff preview's line-number gutter
const DIFF_GUTTER_WIDTH = 6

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
  logFeatureOk('memory_save_capture')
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

/** Columns left for diff lines next to the line-number gutter. */
function diffContentWidth(columns: number): number {
  return columns > DIFF_GUTTER_WIDTH ? columns - DIFF_GUTTER_WIDTH : columns
}

/** Rows of the separators between the hunks of a diff. */
function hunkSeparatorRows(hunks: StructuredPatchHunk[]): number {
  return Math.max(0, hunks.length - 1)
}

/**
 * Rows the preview of a write takes at `width`: an edit's wrapped hunk lines
 * plus the hunk separators, or the wrapped lines of a new memory.
 */
export function countRenderedLines(
  record: MemoryWriteRecord,
  width: number,
): number {
  if (record.isEdit) {
    const contentWidth = diffContentWidth(width)
    let rows = hunkSeparatorRows(record.structuredPatch)
    for (const hunk of record.structuredPatch) {
      rows += countWrappedRows(hunk.lines.join('\n'), contentWidth)
    }
    return rows
  }
  if (record.body === '') return 0
  return countWrappedRows(record.body, width)
}

/**
 * A new memory's body cut to `maxRows` display rows (lines are hard-wrapped),
 * with the number of rows left out.
 */
export function clipMemoryBody(
  body: string,
  width: number,
  maxRows: number,
): { text: string; hiddenRows: number } {
  if (body === '') return { text: '', hiddenRows: 0 }
  if (maxRows <= 0) {
    return { text: '', hiddenRows: countWrappedRows(body, width) }
  }
  if (width <= 0) {
    const lines = body.split('\n')
    const kept = lines.slice(0, maxRows)
    return { text: kept.join('\n'), hiddenRows: lines.length - kept.length }
  }
  if (countWrappedRows(body, width) <= maxRows) {
    return { text: body, hiddenRows: 0 }
  }
  const rows: string[] = []
  let total = 0
  for (const line of body.split('\n')) {
    if (rows.length < maxRows) {
      const wrapped = hardWrapLine(line, width)
      total += wrapped.length
      for (let i = 0; i < wrapped.length && rows.length < maxRows; i++) {
        rows.push(wrapped[i]!)
      }
    } else {
      total += countWrappedRows(line, width)
    }
  }
  return { text: rows.join('\n'), hiddenRows: total - rows.length }
}

/**
 * An edit's hunks cut to `maxRows` display rows (a separator row between hunks
 * counts, and the line that crosses the budget is cut to it), with the number
 * of rows left out.
 */
export function clipHunksToRows(
  hunks: StructuredPatchHunk[],
  width: number,
  maxRows: number,
): { hunks: StructuredPatchHunk[]; hiddenRows: number } {
  const contentWidth = diffContentWidth(width),
    separatorRows = hunkSeparatorRows(hunks),
    hunkLineRows = (list: StructuredPatchHunk[]): number => {
      let rows = 0
      for (const hunk of list) {
        rows += countWrappedRows(hunk.lines.join('\n'), contentWidth)
      }
      return rows
    }
  if (maxRows <= 0) {
    return { hunks: [], hiddenRows: hunkLineRows(hunks) + separatorRows }
  }
  const total = hunkLineRows(hunks) + separatorRows
  if (total <= maxRows) return { hunks, hiddenRows: 0 }
  const kept: StructuredPatchHunk[] = []
  let remaining = maxRows
  for (const hunk of hunks) {
    if (remaining <= 0) break
    if (kept.length > 0) {
      if (remaining <= 1) break
      remaining -= 1
    }
    const lines: string[] = []
    for (const line of hunk.lines) {
      if (remaining <= 0) break
      const rows = countWrappedRows(line, contentWidth)
      if (rows <= remaining) {
        lines.push(line)
        remaining -= rows
        continue
      }
      lines.push(sliceAnsi(line, 0, remaining * contentWidth))
      remaining = 0
    }
    if (lines.length > 0) kept.push({ ...hunk, lines })
  }
  return { hunks: kept, hiddenRows: total - maxRows }
}

/** A line split into the rows of a hard wrap at `width`. */
function hardWrapLine(line: string, width: number): string[] {
  if (line === '') return ['']
  return wrapAnsi(line, width, {
    hard: true,
    wordWrap: false,
    trim: false,
  }).split('\n')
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
      logFeatureOk('memory_save_reject')
      return
    }
    await unlink(record.filePath)
    await removeMemoryIndexEntry(record.filePath)
    logFeatureOk('memory_save_reject')
  } catch (error) {
    if (!isENOENT(error)) {
      logFeatureBad('memory_save_reject', 'memory_save_reject_undo_failed')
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
