import { feature } from 'bun:bundle'
import { readFile, stat, utimes, writeFile } from 'fs/promises'
import { getLocalISODate } from '../constants/common.js'
import { logForDebugging } from '../utils/debug.js'
import { FRONTMATTER_REGEX } from '../utils/frontmatterParser.js'
import { isAutoMemPath, isTinyMemoryEnabled } from './paths.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const teamMemPaths = feature('TEAMMEM')
  ? (require('./teamMemPaths.js') as typeof import('./teamMemPaths.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

/** Tiny-memory stamps apply to auto-memory .md files, not team memory. */
function isStampableMemoryFile(path: string): boolean {
  if (!path.endsWith('.md')) return false
  if (!isTinyMemoryEnabled()) return false
  if (feature('TEAMMEM') && teamMemPaths!.isTeamMemPath(path)) return false
  return isAutoMemPath(path)
}

/**
 * Rewrite a memory file's frontmatter with `update` (null or unchanged = no
 * write), keeping the file's mtime. Returns false when the file could not be
 * read, has no frontmatter, or the write failed.
 */
async function rewriteFrontmatter(
  path: string,
  update: (frontmatter: string) => string | null,
): Promise<boolean> {
  let content: string
  let mtime: Date
  try {
    mtime = (await stat(path)).mtime
    content = await readFile(path, 'utf-8')
  } catch {
    return false
  }
  const match = FRONTMATTER_REGEX.exec(content)
  if (!match) return false
  const frontmatter = match[1] ?? ''
  const updated = update(frontmatter)
  if (updated === null) return true
  if (updated === frontmatter) return true
  const next = `---\n${updated}---\n${content.slice(match[0].length)}`
  try {
    await writeFile(path, next, 'utf-8')
    await utimes(path, new Date(), mtime)
    return true
  } catch (error) {
    logForDebugging(
      `tinyMemoryStamps: stamp failed for ${path}: ${String(error)}`,
      { level: 'debug' },
    )
    return false
  }
}

/** Add `created: <local date>` to a newly written memory file. */
export async function stampMemoryCreated(path: string): Promise<void> {
  if (!isStampableMemoryFile(path)) return
  const today = getLocalISODate()
  await rewriteFrontmatter(path, frontmatter => {
    if (/^created:/m.test(frontmatter)) return null
    return `${frontmatter}created: ${today}\n`
  })
}

let stampLastReadImpl: (path: string) => Promise<void> = async () => {}

/**
 * Enable `last_read: <local date>` stamps on memory reads, written at most
 * once per file per day.
 */
export function enableMemoryLastReadStamps(): void {
  const stampedToday = new Map<string, string>()
  stampLastReadImpl = async path => {
    if (!isStampableMemoryFile(path)) return
    const today = getLocalISODate()
    if (stampedToday.get(path) === today) return
    stampedToday.set(path, today)
    const stamped = await rewriteFrontmatter(path, frontmatter => {
      if (
        frontmatter.match(/^last_read: (\d{4}-\d{2}-\d{2})$/m)?.[1] === today
      )
        return null
      if (/^last_read:/m.test(frontmatter))
        return frontmatter.replace(/^last_read:.*$/m, `last_read: ${today}`)
      return `${frontmatter}last_read: ${today}\n`
    })
    if (!stamped) stampedToday.delete(path)
  }
}

export async function stampMemoryLastRead(path: string): Promise<void> {
  await stampLastReadImpl(path)
}
