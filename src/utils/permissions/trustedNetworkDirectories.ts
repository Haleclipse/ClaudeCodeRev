import { isUncPath, realpathOrNull } from '../isInsideDirectory.js'

/**
 * For a drive-letter path whose real path is a UNC path (a mapped network
 * drive), the pair [path, UNC path]; otherwise [].
 */
export function getMappedDriveRoots(path: string): string[] {
  if (!/^[A-Za-z]:[\\/]/.test(path)) return []
  const realPath = realpathOrNull(path)
  if (realPath != null && isUncPath(realPath)) return [path, realPath]
  return []
}
