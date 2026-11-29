import { feature } from 'bun:bundle'
import { readFile, stat, utimes, writeFile } from 'fs/promises'
import { getSessionId } from '../bootstrap/state.js'
import { getLocalISODate } from '../constants/common.js'
import { logForDebugging } from '../utils/debug.js'
import { FRONTMATTER_REGEX } from '../utils/frontmatterParser.js'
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

/**
 * Stamp memory file content before it is written: `created: <local date>`
 * (tiny memory only) and `originSessionId: <session id>`, each added only when
 * missing from the frontmatter. Returns the content unchanged when the file
 * is not stampable, has no frontmatter, or needs no stamp.
 */
export function stampMemoryFileContent(path: string, content: string): string {
  if (!isStampableMemoryFile(path)) return content
  const match = FRONTMATTER_REGEX.exec(content)
  if (!match) return content
  const frontmatter = match[1] ?? ''
  let updated = frontmatter
  if (isTinyMemoryEnabled() && !/^created:/m.test(updated)) {
    updated = `${updated}created: ${getLocalISODate()}\n`
  }
  if (!/^originSessionId:/m.test(updated)) {
    updated = `${updated}originSessionId: ${getSessionId()}\n`
  }
  if (updated === frontmatter) return content
  return `---\n${updated}---\n${content.slice(match[0].length)}`
}

let stampLastReadImpl: (path: string) => Promise<void> = async () => {}

/**
 * Enable `last_read: <local date>` stamps on memory reads, written at most
 * once per file per day.
 */
export function enableMemoryLastReadStamps(): void {
  const stampedToday = new Map<string, string>()
  stampLastReadImpl = async path => {
    if (!shouldStampLastRead(path)) return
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
