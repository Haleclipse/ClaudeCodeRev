import { feature } from 'bun:bundle'
import { readFile, stat, utimes, writeFile } from 'fs/promises'
import { getSessionId } from '../bootstrap/state.js'
import { getLocalISODate } from '../constants/common.js'
import { logForDebugging } from '../utils/debug.js'
import { FRONTMATTER_REGEX } from '../utils/frontmatterParser.js'
import {
  getMetadataString,
  mergeMetadata,
  parseMemoryFile,
  serializeMemoryFile,
} from './memoryFrontmatter.js'
import { isAutoMemPath, isTinyMemoryEnabled } from './paths.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const teamMemPaths = feature('TEAMMEM')
  ? (require('./teamMemPaths.js') as typeof import('./teamMemPaths.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

/** Memory stamps apply to auto-memory .md files, not team memory. */
function isStampableMemoryFile(path: string): boolean {
  if (!path.endsWith('.md')) return false
  if (feature('TEAMMEM') && teamMemPaths!.isTeamMemPath(path)) return false
  return isAutoMemPath(path)
}

/** `last_read` stamps are tiny-memory only. */
function shouldStampLastRead(path: string): boolean {
  return isTinyMemoryEnabled() && isStampableMemoryFile(path)
}

/**
 * `content` with values set in its frontmatter metadata: `defaults` where the
 * key is missing, `overrides` where the value differs. Unchanged when there is
 * nothing to set or no frontmatter; otherwise the block is regenerated.
 */
function stampMemoryFrontmatter(
  content: string,
  {
    defaults = {},
    overrides = {},
  }: {
    defaults?: Record<string, string>
    overrides?: Record<string, string>
  },
): string {
  if (!FRONTMATTER_REGEX.test(content)) return content
  const { frontmatter, body } = parseMemoryFile(content)
  const differs = ([key, value]: [string, string]) =>
    getMetadataString(frontmatter, key) !== value
  const missing = Object.entries(defaults).filter(
    ([key]) => getMetadataString(frontmatter, key) === null,
  )
  const changed = Object.entries(overrides).filter(differs)
  if (missing.length + changed.length === 0) return content
  return serializeMemoryFile(
    mergeMetadata(frontmatter, Object.fromEntries([...missing, ...changed])),
    body,
  )
}

/**
 * Stamp memory file content before it is written: `metadata.created` (local
 * date, tiny memory only) and `metadata.originSessionId`, each added only when
 * missing. Returns the content unchanged when the file is not stampable, has
 * no frontmatter, or needs no stamp.
 */
export function stampMemoryFileContent(path: string, content: string): string {
  if (!isStampableMemoryFile(path)) return content
  return stampMemoryFrontmatter(content, {
    defaults: {
      ...(isTinyMemoryEnabled() ? { created: getLocalISODate() } : {}),
      originSessionId: getSessionId(),
    },
  })
}

let stampLastReadImpl: (path: string) => Promise<void> = async () => {}

/**
 * Enable `metadata.last_read: <local date>` stamps on memory reads, written at
 * most once per file per day.
 */
export function enableMemoryLastReadStamps(): void {
  const stampedToday = new Map<string, string>()
  stampLastReadImpl = async path => {
    if (!shouldStampLastRead(path)) return
    const today = getLocalISODate()
    if (stampedToday.get(path) === today) return
    stampedToday.set(path, today)
    let mtime: Date
    let content: string
    try {
      mtime = (await stat(path)).mtime
      content = await readFile(path, 'utf-8')
    } catch {
      stampedToday.delete(path)
      return
    }
    const next = stampMemoryFrontmatter(content, {
      overrides: { last_read: today },
    })
    if (next === content) return
    try {
      await writeFile(path, next, 'utf-8')
      // The stamp keeps the file's mtime
      await utimes(path, new Date(), mtime)
    } catch (error) {
      logForDebugging(
        `tinyMemoryStamps: stamp failed for ${path}: ${String(error)}`,
        { level: 'debug' },
      )
      stampedToday.delete(path)
    }
  }
}

export async function stampMemoryLastRead(path: string): Promise<void> {
  await stampLastReadImpl(path)
}
