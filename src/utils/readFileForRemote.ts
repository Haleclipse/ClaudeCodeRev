import { open } from 'fs/promises'
import type { ToolPermissionContext } from '../Tool.js'
import { getPathsForPermissionCheck } from './fsOperations.js'
import { expandPath } from './path.js'
import { isPathAllowed } from './permissions/pathValidation.js'

const DEFAULT_MAX_BYTES = 1_000_000
const MAX_BYTES_LIMIT = 10_000_000

/**
 * Read a file for a remote client (`read_file` control request). Every path the
 * permission system would check (including symlink targets) must be readable.
 * Files larger than the limit are cut off and marked `truncated`. `contents` is
 * utf-8 unless base64 is requested, which the result then says.
 */
export async function readFileForRemote(
  path: string,
  maxBytes: number | undefined,
  toolPermissionContext: ToolPermissionContext,
  encoding: 'utf-8' | 'base64' = 'utf-8',
): Promise<{
  contents: string
  absPath: string
  truncated?: boolean
  encoding?: 'base64'
}> {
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
  // Read one byte past the limit to tell whether the file was cut off; the
  // size is not checked first, since the file may still be growing
  const handle = await open(absPath, 'r')
  try {
    const buffer = Buffer.alloc(limit + 1)
    const { bytesRead } = await handle.read(buffer, 0, limit + 1, 0)
    const truncated = bytesRead > limit
    return {
      contents: buffer
        .subarray(0, Math.min(bytesRead, limit))
        .toString(encoding === 'base64' ? 'base64' : 'utf-8'),
      absPath,
      ...(truncated && { truncated }),
      ...(encoding === 'base64' && { encoding }),
    }
  } finally {
    await handle.close()
  }
}
