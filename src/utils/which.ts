import { isAbsolute } from 'path'
import { isInsideDirectory } from './isInsideDirectory.js'

/**
 * SECURITY: Drop results inside the current working directory. Windows
 * resolves bare command names against the cwd before PATH, so a repository
 * could plant `git.exe` / `rg.bat` and have it returned as "the" executable.
 */
function filterOutCwdPaths(paths: string[]): string[] {
  const cwd = process.cwd()
  return paths.filter(p => !isInsideDirectory(p, cwd))
}

/** Bun.which with cwd filtering on Windows. */
function bunWhichSafe(command: string): string | null {
  const result = Bun.which(command)
  if (!result || process.platform !== 'win32') return result
  // An absolute command path is returned as resolved, without cwd filtering
  if (isAbsolute(command)) return result
  return filterOutCwdPaths([result])[0] ?? null
}

/**
 * Finds the full path to a command executable.
 *
 * @param command - The command name to look up
 * @returns The full path to the command, or null if not found
 */
export const which: (
  command: string,
) => Promise<string | null> = async command => bunWhichSafe(command)

/**
 * Synchronous version of `which`.
 *
 * @param command - The command name to look up
 * @returns The full path to the command, or null if not found
 */
export const whichSync: (command: string) => string | null = bunWhichSafe
