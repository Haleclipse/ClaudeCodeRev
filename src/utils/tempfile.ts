import { createHash, randomUUID } from 'crypto'
import { chmodSync, lstatSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

/**
 * Base directory for temporary files: CLAUDE_CODE_TMPDIR when set, /tmp on
 * macOS, otherwise the OS temp directory.
 */
export function getTempDir(): string {
  if (process.env.CLAUDE_CODE_TMPDIR) {
    return process.env.CLAUDE_CODE_TMPDIR
  }
  if (process.platform === 'darwin') {
    return '/tmp'
  }
  return tmpdir()
}

// The per-user temp directory that already passed the checks below
let checkedUserTempDir: string | undefined

/**
 * Throw unless `dir` is a directory (not a symlink) owned by the current user;
 * any other permission bits than 0700 are reset. No-op without getuid.
 */
function checkUserTempDir(dir: string): void {
  const uid = process.getuid?.()
  if (uid === undefined) return
  const advice =
    'Set CLAUDE_CODE_TMPDIR to a directory you control, or ask an administrator to remove it.'
  const stats = lstatSync(dir)
  if (!stats.isDirectory()) {
    throw new Error(
      `Temp directory ${dir} is not a directory (may be an attacker-planted symlink). Refusing to use it. ${advice}`,
    )
  }
  if (stats.uid !== uid) {
    throw new Error(
      `Temp directory ${dir} is owned by uid ${stats.uid}, expected ${uid}. Refusing to use it — another user may have pre-created it. ${advice}`,
    )
  }
  if ((stats.mode & 0o777) !== 0o700) chmodSync(dir, 0o700)
}

/**
 * Per-user directory inside getTempDir(): claude-<uid>, with uid 0 where the
 * process has none. Created (0700) and checked on first use; throws when the
 * checks fail.
 */
export function getUserTempDir(): string {
  const name = `claude-${process.getuid?.() ?? 0}`
  const dir = join(getTempDir(), name)
  if (dir !== checkedUserTempDir) {
    if (typeof process.getuid === 'function') {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      checkUserTempDir(dir)
    } else {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
      } catch {}
    }
    checkedUserTempDir = dir
  }
  return dir
}

/**
 * Generate a temporary file path.
 *
 * @param prefix Optional prefix for the temp file name
 * @param extension Optional file extension (defaults to '.md')
 * @param options.contentHash When provided, the identifier is derived from a
 *   SHA-256 hash of this string (first 16 hex chars). This produces a path
 *   that is stable across process boundaries — any process with the same
 *   content will get the same path. Use this when the path ends up in content
 *   sent to the Anthropic API (e.g., sandbox deny lists in tool descriptions),
 *   because a random UUID would change on every subprocess spawn and
 *   invalidate the prompt cache prefix.
 * @returns Temp file path
 */
export function generateTempFilePath(
  prefix: string = 'claude-prompt',
  extension: string = '.md',
  options?: { contentHash?: string },
): string {
  const id = options?.contentHash
    ? createHash('sha256')
        .update(options.contentHash)
        .digest('hex')
        .slice(0, 16)
    : randomUUID()
  return join(getTempDir(), `${prefix}-${id}${extension}`)
}
