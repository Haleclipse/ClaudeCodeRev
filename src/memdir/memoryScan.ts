/**
 * Memory-directory scanning primitives. Split out of findRelevantMemories.ts
 * so extractMemories can import the scan without pulling in sideQuery and
 * the API-client chain (which closed a cycle through memdir.ts — #25372).
 */

import { readdir } from 'fs/promises'
import { basename, join } from 'path'
import {
  logFeatureOk,
  logFeatureSad,
} from '../services/analytics/featureHealth.js'
import { parseFrontmatter } from '../utils/frontmatterParser.js'
import { readFileInRange } from '../utils/readFileInRange.js'
import { type MemoryType, parseMemoryType } from './memoryTypes.js'
import { isTinyMemoryEnabled } from './paths.js'

export type MemoryHeader = {
  filename: string
  filePath: string
  mtimeMs: number
  description: string | null
  type: MemoryType | undefined
  created: string | null
  last_read: string | null
  /** File body; tiny memory only (null otherwise). */
  content: string | null
}

const MAX_MEMORY_FILES = 200
const TINY_MAX_MEMORY_FILES = 250
const FRONTMATTER_MAX_LINES = 30
// Tiny memory manifests carry file bodies, so read past the frontmatter
const TINY_FRONTMATTER_MAX_LINES = 200

/** `created: YYYY-MM-DD` frontmatter value → local-midnight epoch ms. */
function parseCreatedDate(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const time = new Date(year, month - 1, day).getTime()
  return Number.isNaN(time) ? null : time
}

/**
 * Scan a memory directory for .md files, read their frontmatter, and return
 * a header list sorted newest-first (capped at MAX_MEMORY_FILES). Shared by
 * findRelevantMemories (query-time recall) and extractMemories (pre-injects
 * the listing so the extraction agent doesn't spend a turn on `ls`).
 *
 * Single-pass: readFileInRange stats internally and returns mtimeMs, so we
 * read-then-sort rather than stat-sort-read. For the common case (N ≤ 200)
 * this halves syscalls vs a separate stat round; for large N we read a few
 * extra small files but still avoid the double-stat on the surviving 200.
 */
export async function scanMemoryFiles(
  memoryDir: string,
  signal: AbortSignal,
): Promise<MemoryHeader[]> {
  const tinyMemory = isTinyMemoryEnabled()
  const maxLines = tinyMemory
    ? TINY_FRONTMATTER_MAX_LINES
    : FRONTMATTER_MAX_LINES
  try {
    const entries = await readdir(memoryDir, { recursive: true })
    const mdFiles = entries.filter(
      f => f.endsWith('.md') && basename(f) !== 'MEMORY.md',
    )

    const headerResults = await Promise.allSettled(
      mdFiles.map(async (relativePath): Promise<MemoryHeader> => {
        const filePath = join(memoryDir, relativePath)
        const { content, mtimeMs } = await readFileInRange(
          filePath,
          0,
          maxLines,
          undefined,
          signal,
        )
        const { frontmatter, content: body } = parseFrontmatter(
          content,
          filePath,
        )
        // Tiny memory files are immutable: order them by their created stamp
        const sortTime =
          (tinyMemory ? parseCreatedDate(frontmatter.created) : null) ?? mtimeMs
        return {
          filename: relativePath,
          filePath,
          mtimeMs: sortTime,
          description: frontmatter.description || null,
          type: parseMemoryType(frontmatter.type),
          created:
            typeof frontmatter.created === 'string'
              ? frontmatter.created
              : null,
          last_read:
            typeof frontmatter.last_read === 'string'
              ? frontmatter.last_read
              : null,
          content: tinyMemory ? body.trim() || null : null,
        }
      }),
    )

    const headers = headerResults
      .filter(
        (r): r is PromiseFulfilledResult<MemoryHeader> =>
          r.status === 'fulfilled',
      )
      .map(r => r.value)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, tinyMemory ? TINY_MAX_MEMORY_FILES : MAX_MEMORY_FILES)
    logFeatureOk('memory_scan')
    return headers
  } catch {
    logFeatureSad('memory_scan', 'memory_scan_readdir_failed')
    return []
  }
}

/**
 * Format memory headers as a text manifest: one line per file with
 * [type] filename (timestamp): description. Used by both the recall
 * selector prompt and the extraction-agent prompt.
 */
export function formatMemoryManifest(memories: MemoryHeader[]): string {
  return memories
    .map(m => {
      const tag = m.type ? `[${m.type}] ` : ''
      const ts = new Date(m.mtimeMs).toISOString()
      const header = `- ${tag}${m.filename} (${ts})`
      // Tiny memory entries carry the whole (one-paragraph) body
      if (m.content !== null) {
        const body = m.content.replace(/\n/g, '\n  ')
        return `${header}\n  ${body}`
      }
      return m.description ? `${header}: ${m.description}` : header
    })
    .join('\n')
}
