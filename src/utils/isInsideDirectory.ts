import { realpathSync } from 'fs'
import { dirname, resolve, sep } from 'path'

/** Two leading slashes or backslashes, in any mix, make a UNC path. */
export function isUncPath(path: string): boolean {
  return /^[\\/]{2}/.test(path)
}

/**
 * Drop the `\\?\` long-path prefix from a drive-letter path, and turn a
 * `\\?\UNC\` path into a plain UNC one.
 */
function stripLongPathPrefix(path: string): string {
  if (path.startsWith('\\\\?\\UNC\\')) return '\\\\' + path.slice(8)
  if (path.startsWith('\\\\?\\') && path.length >= 7 && path[5] === ':') {
    return path.slice(4)
  }
  return path
}

export function realpathOrNull(path: string): string | null {
  try {
    return stripLongPathPrefix(realpathSync.native(path))
  } catch {
    return null
  }
}

/**
 * Whether filePath is inside directory: its parent is the directory, or it
 * sits below it. Compared case-insensitively, first on the resolved paths and
 * then on the real paths, so links into the directory count. An unresolvable
 * directory gives false; an unresolvable parent of filePath gives true.
 */
export function isInsideDirectory(filePath: string, directory: string): boolean {
  const dir = resolve(directory).toLowerCase()
  const target = resolve(filePath).toLowerCase()
  if (dirname(target) === dir || target.startsWith(dir + sep)) return true
  const realDir = realpathOrNull(directory)?.toLowerCase()
  if (realDir == null) return false
  const realParent = realpathOrNull(dirname(resolve(filePath)))?.toLowerCase()
  if (realParent == null) return true
  return realParent === realDir || realParent.startsWith(realDir + sep)
}
