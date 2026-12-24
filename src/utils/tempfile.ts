import { createHash, randomUUID } from 'crypto'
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

/**
 * Per-user directory inside getTempDir(): claude-<uid>, with uid 0 where the
 * process has none. Not created here.
 */
export function getUserTempDir(): string {
  const name = `claude-${process.getuid?.() ?? 0}`
  return join(getTempDir(), name)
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
