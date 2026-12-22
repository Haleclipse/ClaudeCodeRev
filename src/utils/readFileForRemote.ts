import { open, readFile, stat } from 'fs/promises'
import type { ToolPermissionContext } from '../Tool.js'
import { getPathsForPermissionCheck } from './fsOperations.js'
import { expandPath } from './path.js'
import { isPathAllowed } from './permissions/pathValidation.js'

const DEFAULT_MAX_BYTES = 1_000_000
const MAX_BYTES_LIMIT = 10_000_000

/**
 * Read a file for a remote client (`read_file` control request). Every path the
 * permission system would check (including symlink targets) must be readable.
 * Files larger than the limit are cut off and marked `truncated`.
 */
export async function readFileForRemote(
  path: string,
  maxBytes: number | undefined,
  toolPermissionContext: ToolPermissionContext,
): Promise<{ contents: string; absPath: string; truncated?: boolean }> {
  const absPath = expandPath(path)
  for (const candidate of getPathsForPermissionCheck(absPath)) {
    if (!isPathAllowed(candidate, toolPermissionContext, 'read').allowed) {
      throw new Error(`read denied: ${path}`)
    }
  }

  const limit = Math.min(
    maxBytes && maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES,
    MAX_BYTES_LIMIT,
  )
  const { size } = await stat(absPath)
  if (size <= limit) {
    return { contents: await readFile(absPath, 'utf-8'), absPath }
  }

  const handle = await open(absPath, 'r')
  try {
    const buffer = Buffer.alloc(limit)
    const { bytesRead } = await handle.read(buffer, 0, limit, 0)
    return {
      contents: buffer.subarray(0, bytesRead).toString('utf-8'),
      absPath,
      truncated: true,
    }
  } finally {
    await handle.close()
  }
}
