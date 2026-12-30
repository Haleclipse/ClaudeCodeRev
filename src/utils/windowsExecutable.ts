import { execFileSync } from 'child_process'
import { join } from 'path'
import { isInsideDirectory } from './isInsideDirectory.js'

function isWindows(): boolean {
  return process.platform === 'win32'
}

// where.exe lookups, keyed by executable name; null for a name it did not find
const whereCache = new Map<string, string | null>()

const WHERE_EXE_TIMEOUT_MS = 5000

/**
 * Find an executable on Windows via where.exe, skipping any result inside the
 * current working directory.
 *
 * SECURITY: Windows resolves bare command names against the current directory
 * before PATH, so a repository can plant `git.bat` / `rg.exe` next to the
 * user's files and have it run instead of the real tool. where.exe itself is
 * invoked by absolute path (System32) for the same reason.
 *
 * Matches are cached for the life of the process, and so is where.exe finding
 * nothing. Any other failure, or only matches inside the cwd, is looked up
 * again.
 *
 * @returns The first matching path outside the cwd, or null if none
 */
export function findWindowsExecutable(name: string): string | null {
  const cached = whereCache.get(name)
  if (cached !== undefined) return cached

  const systemRoot = process.env.SYSTEMROOT || 'C:\\Windows'
  const whereExe = join(systemRoot, 'System32', 'where.exe')
  try {
    const output = execFileSync(whereExe, [name], {
      stdio: 'pipe',
      encoding: 'utf8',
      timeout: WHERE_EXE_TIMEOUT_MS,
      windowsHide: true,
      env: process.env,
    })
    const paths = output
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
    const cwd = process.cwd()
    for (const candidate of paths) {
      if (isInsideDirectory(candidate, cwd)) continue
      whereCache.set(name, candidate)
      return candidate
    }
    return null
  } catch (error) {
    if (isNotFoundExit(error)) whereCache.set(name, null)
    return null
  }
}

/** where.exe ran to the end and exits with 1 when it found nothing. */
function isNotFoundExit(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const status = 'status' in error ? error.status : undefined,
    signal = 'signal' in error ? error.signal : undefined,
    code = 'code' in error ? error.code : undefined
  return status === 1 && !signal && !code
}

/**
 * Resolve a command name to the executable that is safe to spawn. Off Windows,
 * or when the command is already a path, it is returned unchanged. On Windows
 * a bare name is resolved via findWindowsExecutable — null means only an
 * unsafe (cwd) match exists, or none at all.
 */
export function resolveWindowsExecutable(name: string): string | null {
  if (!isWindows()) return name
  if (name.includes('/') || name.includes('\\')) return name
  return findWindowsExecutable(name)
}
