import { mkdir } from 'fs/promises'
import { dirname, extname } from 'path'
import { expandPath } from '../../utils/path.js'
import { writeFileSync_DEPRECATED } from '../../utils/slowOperations.js'

/**
 * Resolves the target path for an exported conversation: appends `.txt` only
 * when the name has no extension, then expands `~` and relative paths
 * (relative to the cwd; absolute paths are kept).
 */
function resolveExportFilePath(filename: string): string {
  const withExtension = extname(filename) === '' ? `${filename}.txt` : filename
  return expandPath(withExtension)
}

/**
 * Writes an exported conversation to disk, creating parent directories as
 * needed. Returns the final path written.
 */
export async function writeExportFile(
  filename: string,
  content: string,
): Promise<string> {
  const filepath = resolveExportFilePath(filename)
  await mkdir(dirname(filepath), { recursive: true })
  writeFileSync_DEPRECATED(filepath, content, {
    encoding: 'utf-8',
    flush: true,
  })
  return filepath
}
