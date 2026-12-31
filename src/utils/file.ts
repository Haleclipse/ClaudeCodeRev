import { randomBytes } from 'crypto'
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fsyncSync,
  openSync,
  writeFileSync,
} from 'fs'
import {
  type FileHandle,
  lstat,
  open,
  readlink,
  realpath,
  stat,
} from 'fs/promises'
import { homedir } from 'os'
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
  sep,
} from 'path'
import { getCwd } from '../utils/cwd.js'
import { logForDebugging } from './debug.js'
import { isEnvTruthy } from './envUtils.js'
import { getErrnoCode, isENOENT, isFsInaccessible } from './errors.js'
import {
  detectEncodingForResolvedPath,
  detectLineEndingsForString,
  type LineEndingType,
} from './fileRead.js'
import { getFsImplementation, safeResolvePath } from './fsOperations.js'
import { logError } from './log.js'
import { expandPath } from './path.js'
import { getPlatform } from './platform.js'

export type File = {
  filename: string
  content: string
}

/**
 * Check if a path exists asynchronously.
 */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

export const MAX_OUTPUT_SIZE = 0.25 * 1024 * 1024 // 0.25MB in bytes

export function readFileSafe(filepath: string): string | null {
  try {
    const fs = getFsImplementation()
    return fs.readFileSync(filepath, { encoding: 'utf8' })
  } catch (error) {
    logForDebugging(`readFileSafe failed for ${filepath}: ${error}`, {
      level: 'error',
    })
    return null
  }
}

/**
 * Get the normalized modification time of a file in milliseconds.
 * Uses Math.floor to ensure consistent timestamp comparisons across file operations,
 * reducing false positives from sub-millisecond precision changes (e.g., from IDE
 * file watchers that touch files without changing content).
 */
export function getFileModificationTime(filePath: string): number {
  const fs = getFsImplementation()
  return Math.floor(fs.statSync(filePath).mtimeMs)
}

/**
 * Async variant of getFileModificationTime. Same floor semantics.
 * Use this in async paths (getChangedFiles runs every turn on every readFileState
 * entry — sync statSync there triggers the slow-operation indicator on network/
 * slow disks).
 */
export async function getFileModificationTimeAsync(
  filePath: string,
): Promise<number> {
  const s = await getFsImplementation().stat(filePath)
  return Math.floor(s.mtimeMs)
}

export function isPerforceMode(): boolean {
  return isEnvTruthy(process.env.CLAUDE_CODE_PERFORCE_MODE)
}

/**
 * CLAUDE_CODE_PERFORCE_MODE: a file whose owner write bit (0o200) is unset
 * has not been opened for edit.
 */
export function isPerforceReadOnly(mode: number): boolean {
  return isPerforceMode() && (mode & 0o200) === 0
}

export const PERFORCE_READ_ONLY_MESSAGE =
  'File is read-only — it has not been opened for edit in Perforce. Run `p4 edit <file>` to check it out, then retry. Do not chmod the file writable; that bypasses Perforce tracking.'

// The tail of the write chain of each path
const fileWriteQueues = new Map<string, Promise<void>>()

/**
 * Runs `fn` after the earlier calls for the same path string have settled; a
 * failed one does not block the next.
 */
export function withFileWriteLock<T>(
  path: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = fileWriteQueues.get(path) ?? Promise.resolve()
  const result = previous.then(fn)
  const tail = result.then(
    () => {},
    () => {},
  )
  fileWriteQueues.set(path, tail)
  void tail.then(() => {
    if (fileWriteQueues.get(path) === tail) fileWriteQueues.delete(path)
  })
  return result
}

export async function writeTextContent(
  filePath: string,
  content: string,
  encoding: BufferEncoding,
  endings: LineEndingType,
): Promise<void> {
  let toWrite = content
  if (endings === 'CRLF') {
    // Normalize any existing CRLF to LF first so a new_string that already
    // contains \r\n (raw model output) doesn't become \r\r\n after the join.
    toWrite = content.replaceAll('\r\n', '\n').split('\n').join('\r\n')
  }

  await writeFileAndFlush(filePath, toWrite, { encoding })
}

export function detectFileEncoding(filePath: string): BufferEncoding {
  try {
    const fs = getFsImplementation()
    const { resolvedPath } = safeResolvePath(fs, filePath)
    return detectEncodingForResolvedPath(resolvedPath)
  } catch (error) {
    if (isFsInaccessible(error)) {
      logForDebugging(
        `detectFileEncoding failed for expected reason: ${error.code}`,
        {
          level: 'debug',
        },
      )
    } else {
      logError(error)
    }
    return 'utf8'
  }
}

export function detectLineEndings(
  filePath: string,
  encoding: BufferEncoding = 'utf8',
): LineEndingType {
  try {
    const fs = getFsImplementation()
    const { resolvedPath } = safeResolvePath(fs, filePath)
    const { buffer, bytesRead } = fs.readSync(resolvedPath, { length: 4096 })

    const content = buffer.toString(encoding, 0, bytesRead)
    return detectLineEndingsForString(content)
  } catch (error) {
    if (isFsInaccessible(error)) {
      logForDebugging(
        `detectLineEndings failed for expected reason: ${error.code}`,
        {
          level: 'debug',
        },
      )
    } else {
      logError(error)
    }
    return 'LF'
  }
}

export function convertLeadingTabsToSpaces(content: string): string {
  // The /gm regex scans every line even on no-match; skip it entirely
  // for the common tab-free case.
  if (!content.includes('\t')) return content
  return content.replace(/^\t+/gm, _ => '  '.repeat(_.length))
}

export function getAbsoluteAndRelativePaths(path: string | undefined): {
  absolutePath: string | undefined
  relativePath: string | undefined
} {
  const absolutePath = path ? expandPath(path) : undefined
  const relativePath = absolutePath
    ? relative(getCwd(), absolutePath)
    : undefined
  return { absolutePath, relativePath }
}

export function getDisplayPath(filePath: string): string {
  // Use relative path if file is in the current working directory
  const { relativePath } = getAbsoluteAndRelativePaths(filePath)
  if (relativePath && !relativePath.startsWith('..')) {
    return relativePath
  }

  // Use tilde notation for files in home directory
  const homeDir = homedir()
  if (filePath.startsWith(homeDir + sep)) {
    return '~' + filePath.slice(homeDir.length)
  }

  // Otherwise return the absolute path
  return filePath
}

/**
 * Find files with the same name but different extensions in the same directory
 * @param filePath The path to the file that doesn't exist
 * @returns The found file with a different extension, or undefined if none found
 */

export function findSimilarFile(filePath: string): string | undefined {
  const fs = getFsImplementation()
  try {
    const dir = dirname(filePath)
    const fileBaseName = basename(filePath, extname(filePath))

    // Get all files in the directory
    const files = fs.readdirSync(dir)

    // Find files with the same base name but different extension
    const similarFiles = files.filter(
      file =>
        basename(file.name, extname(file.name)) === fileBaseName &&
        join(dir, file.name) !== filePath,
    )

    // Return just the filename of the first match if found
    const firstMatch = similarFiles[0]
    if (firstMatch) {
      return firstMatch.name
    }
    return undefined
  } catch (error) {
    // Missing dir (ENOENT) is expected; for other errors log and return undefined
    if (!isENOENT(error)) {
      logForDebugging(`findSimilarFile failed for ${filePath}: ${error}`, {
        level: 'error',
      })
    }
    return undefined
  }
}

/**
 * Marker included in file-not-found error messages that contain a cwd note.
 * UI renderers check for this to show a short "File not found" message.
 */
export const FILE_NOT_FOUND_CWD_NOTE = 'Note: your current working directory is'

/**
 * Suggests a corrected path under the current working directory when a file/directory
 * is not found. Detects the "dropped repo folder" pattern where the model constructs
 * an absolute path missing the repo directory component.
 *
 * Example:
 *   cwd = /Users/zeeg/src/currentRepo
 *   requestedPath = /Users/zeeg/src/foobar           (doesn't exist)
 *   returns        /Users/zeeg/src/currentRepo/foobar (if it exists)
 *
 * @param requestedPath - The absolute path that was not found
 * @returns The corrected path if found under cwd, undefined otherwise
 */
export async function suggestPathUnderCwd(
  requestedPath: string,
): Promise<string | undefined> {
  const cwd = getCwd()
  const cwdParent = dirname(cwd)

  // Resolve symlinks in the requested path's parent directory (e.g., /tmp -> /private/tmp on macOS)
  // so the prefix comparison works correctly against the cwd (which is already realpath-resolved).
  let resolvedPath = requestedPath
  try {
    const resolvedDir = await realpath(dirname(requestedPath))
    resolvedPath = join(resolvedDir, basename(requestedPath))
  } catch {
    // Parent directory doesn't exist, use the original path
  }

  // Only check if the requested path is under cwd's parent but not under cwd itself.
  // When cwdParent is the root directory (e.g., '/'), use it directly as the prefix
  // to avoid a double-separator '//' that would never match.
  const cwdParentPrefix = cwdParent === sep ? sep : cwdParent + sep
  // On Windows the comparisons are case-insensitive
  const isWindows = getPlatform() === 'windows'
  const normalizeCase = isWindows
    ? (path: string) => path.toLowerCase()
    : (path: string) => path
  const comparablePath = normalizeCase(resolvedPath)
  if (
    !comparablePath.startsWith(normalizeCase(cwdParentPrefix)) ||
    comparablePath.startsWith(normalizeCase(cwd + sep)) ||
    comparablePath === normalizeCase(cwd)
  ) {
    return undefined
  }

  // Get the relative path from the parent directory
  const relFromParent = relative(cwdParent, resolvedPath)

  // Check if the same relative path exists under cwd
  const correctedPath = join(cwd, relFromParent)
  try {
    await stat(correctedPath)
    return correctedPath
  } catch {
    return undefined
  }
}

/**
 * Adds cat -n style line numbers to the content. The number is followed by a
 * tab, or with tabAwareSeparator by `:` when any line starts with a tab.
 */
export function addLineNumbers({
  content,
  // 1-indexed
  startLine,
  tabAwareSeparator = false,
}: {
  content: string
  startLine: number
  tabAwareSeparator?: boolean
}): string {
  if (!content) {
    return ''
  }

  const separator =
    tabAwareSeparator && (content.startsWith('\t') || content.includes('\n\t'))
      ? ':'
      : '\t'
  const numbered: string[] = []
  let lineNumber = startLine
  let lineStart = 0
  let newlinePos = content.indexOf('\n')
  while (newlinePos !== -1) {
    numbered.push(
      formatNumberedLine(
        content.slice(lineStart, newlinePos),
        lineNumber++,
        separator,
      ),
    )
    lineStart = newlinePos + 1
    newlinePos = content.indexOf('\n', lineStart)
  }
  numbered.push(
    formatNumberedLine(content.slice(lineStart), lineNumber, separator),
  )
  return numbered.join('\n')
}

function formatNumberedLine(
  line: string,
  lineNumber: number,
  separator: string,
): string {
  const text = line.endsWith('\r') ? line.slice(0, -1) : line
  return `${lineNumber}${separator}${text}`
}

/**
 * Inverse of addLineNumbers — strips the `N→`, `N\t` or `N:` prefix from a
 * single line. Co-located so format changes here and in addLineNumbers stay in
 * sync.
 */
export function stripLineNumberPrefix(line: string): string {
  const match = line.match(/^\s*\d+[\u2192\t:](.*)$/)
  return match?.[1] ?? line
}

/**
 * Checks if a directory is empty.
 * @param dirPath The path to the directory to check
 * @returns true if the directory is empty or does not exist, false otherwise
 */
export function isDirEmpty(dirPath: string): boolean {
  try {
    return getFsImplementation().isDirEmptySync(dirPath)
  } catch (e) {
    // ENOENT: directory doesn't exist, consider it empty
    // Other errors (EPERM on macOS protected folders, etc.): assume not empty
    return isENOENT(e)
  }
}

/**
 * Writes to a file and flushes the file to disk
 * @param filePath The path to the file to write to
 * @param content The content to write to the file
 * @param options Options for writing the file, including encoding and mode.
 *   Unless `allowSymlink` is set, a target that is a symlink is refused, and
 *   with `checkParentDir` so is a symlinked parent directory. With
 *   `allowSymlink` the write goes to the link target and the link is preserved
 * @deprecated Use `fs.promises.writeFile` with flush option instead for non-blocking writes.
 * Sync file writes block the event loop and cause performance issues.
 */
export function writeFileSyncAndFlush_DEPRECATED(
  filePath: string,
  content: string,
  options: {
    encoding: BufferEncoding
    mode?: number
    allowSymlink?: boolean
    checkParentDir?: boolean
  } = { encoding: 'utf-8' },
): void {
  const fs = getFsImplementation()
  const noFollow = options.allowSymlink ? 0 : fsConstants.O_NOFOLLOW

  let targetPath = filePath
  let targetMode: number | undefined
  let targetExists = false

  if (options.allowSymlink) {
    // Check if the target file is a symlink to preserve it
    // Note: We don't use safeResolvePath here because we need to manually handle
    // symlinks to ensure we write to the target while preserving the symlink itself
    try {
      // Try to read the symlink - if successful, it's a symlink
      const linkTarget = fs.readlinkSync(filePath)
      // Resolve to absolute path
      targetPath = isAbsolute(linkTarget)
        ? linkTarget
        : resolve(dirname(filePath), linkTarget)
      logForDebugging(`Writing through symlink: ${filePath} -> ${targetPath}`)
    } catch {
      // ENOENT (doesn't exist) or EINVAL (not a symlink) — keep targetPath = filePath
    }
  } else {
    if (options.checkParentDir) {
      // Opening with O_NOFOLLOW fails on a symlinked directory; other errors
      // are ignored here
      try {
        closeSync(
          openSync(
            dirname(filePath),
            fsConstants.O_RDONLY |
              fsConstants.O_DIRECTORY |
              fsConstants.O_NOFOLLOW,
          ),
        )
      } catch (e) {
        const code = getErrnoCode(e)
        if (code === 'ELOOP' || code === 'ENOTDIR') {
          throw new Error(
            `Refusing to write into symlinked directory: ${dirname(filePath)}`,
          )
        }
      }
    }
    try {
      const linkStats = fs.lstatSync(filePath)
      if (linkStats.isSymbolicLink()) {
        throw new Error(
          `Refusing to write through symlink: ${filePath}. Resolve the symlink and pass the real target path explicitly.`,
        )
      }
      targetMode = linkStats.mode
      targetExists = true
    } catch (e) {
      if (!isENOENT(e)) throw e
    }
  }

  // Try atomic write first
  const tempPath = `${targetPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`

  // Permissions of an existing link target (reused in both atomic and fallback paths)
  if (options.allowSymlink && !targetExists) {
    try {
      targetMode = fs.statSync(targetPath).mode
      targetExists = true
    } catch (e) {
      if (!isENOENT(e)) throw e
    }
  }
  if (targetExists && targetMode !== undefined) {
    logForDebugging(`Preserving file permissions: ${targetMode.toString(8)}`)
  } else if (options.mode !== undefined) {
    // Use provided mode for new files
    targetMode = options.mode
    logForDebugging(`Setting permissions for new file: ${targetMode.toString(8)}`)
  }

  try {
    logForDebugging(`Writing to temp file: ${tempPath}`)

    // Create the temp file exclusively, with the mode if it is for a new file
    const fd = openSync(
      tempPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        noFollow,
      !targetExists && options.mode !== undefined ? options.mode : undefined,
    )
    try {
      writeFileSync(fd, content, { encoding: options.encoding })
      // For existing files, apply their permissions
      if (targetExists && targetMode !== undefined) {
        fchmodSync(fd, targetMode)
        logForDebugging(`Applied original permissions to temp file`)
      }
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    logForDebugging(
      `Temp file written successfully, size: ${content.length} bytes`,
    )

    // Atomic rename (on POSIX systems, this is atomic)
    // On Windows, this will overwrite the destination if it exists
    logForDebugging(`Renaming ${tempPath} to ${targetPath}`)
    fs.renameSync(tempPath, targetPath)
    logForDebugging(`File ${targetPath} written atomically`)
  } catch (atomicError) {
    logForDebugging(`Failed to write file atomically: ${atomicError}`, {
      level: 'error',
    })

    // Clean up temp file on error
    try {
      logForDebugging(`Cleaning up temp file: ${tempPath}`)
      fs.unlinkSync(tempPath)
    } catch (cleanupError) {
      logForDebugging(`Failed to clean up temp file: ${cleanupError}`)
    }

    // Fallback to non-atomic write
    logForDebugging(`Falling back to non-atomic write for ${targetPath}`)
    let fd: number
    try {
      fd = openSync(
        targetPath,
        fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_TRUNC |
          noFollow,
        // Only set mode for new files
        !targetExists && options.mode !== undefined ? options.mode : undefined,
      )
    } catch (openError) {
      if (getErrnoCode(openError) === 'ELOOP') {
        throw new Error(
          `Refusing to write through symlink: ${targetPath} (O_NOFOLLOW)`,
        )
      }
      logForDebugging(`Non-atomic write also failed: ${openError}`)
      throw openError
    }
    try {
      writeFileSync(fd, content, { encoding: options.encoding })
      fsyncSync(fd)
      logForDebugging(
        `File ${targetPath} written successfully with non-atomic fallback`,
      )
    } finally {
      closeSync(fd)
    }
  }
}

// writeFileSyncAndFlush_DEPRECATED with fs/promises
async function writeFileAndFlush(
  filePath: string,
  content: string,
  options: {
    encoding: BufferEncoding
    mode?: number
    allowSymlink?: boolean
    checkParentDir?: boolean
  } = { encoding: 'utf-8' },
): Promise<void> {
  const fs = getFsImplementation()
  const noFollow = options.allowSymlink ? 0 : fsConstants.O_NOFOLLOW

  let targetPath = filePath
  let targetMode: number | undefined
  let targetExists = false

  if (options.allowSymlink) {
    // Check if the target file is a symlink to preserve it
    // Note: We don't use safeResolvePath here because we need to manually handle
    // symlinks to ensure we write to the target while preserving the symlink itself
    try {
      // Try to read the symlink - if successful, it's a symlink
      const linkTarget = await readlink(filePath)
      // Resolve to absolute path
      targetPath = isAbsolute(linkTarget)
        ? linkTarget
        : resolve(dirname(filePath), linkTarget)
      logForDebugging(`Writing through symlink: ${filePath} -> ${targetPath}`)
    } catch {
      // ENOENT (doesn't exist) or EINVAL (not a symlink) — keep targetPath = filePath
    }
  } else {
    if (options.checkParentDir) {
      // Opening with O_NOFOLLOW fails on a symlinked directory; other errors
      // are ignored here
      try {
        await (
          await open(
            dirname(filePath),
            fsConstants.O_RDONLY |
              fsConstants.O_DIRECTORY |
              fsConstants.O_NOFOLLOW,
          )
        ).close()
      } catch (e) {
        const code = getErrnoCode(e)
        if (code === 'ELOOP' || code === 'ENOTDIR') {
          throw new Error(
            `Refusing to write into symlinked directory: ${dirname(filePath)}`,
          )
        }
      }
    }
    try {
      const linkStats = await lstat(filePath)
      if (linkStats.isSymbolicLink()) {
        throw new Error(
          `Refusing to write through symlink: ${filePath}. Resolve the symlink and pass the real target path explicitly.`,
        )
      }
      targetMode = linkStats.mode
      targetExists = true
    } catch (e) {
      if (!isENOENT(e)) throw e
    }
  }

  // Try atomic write first
  const tempPath = `${targetPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`

  // Permissions of an existing link target (reused in both atomic and fallback paths)
  if (options.allowSymlink && !targetExists) {
    try {
      targetMode = (await fs.stat(targetPath)).mode
      targetExists = true
    } catch (e) {
      if (!isENOENT(e)) throw e
    }
  }
  if (targetExists && targetMode !== undefined) {
    logForDebugging(`Preserving file permissions: ${targetMode.toString(8)}`)
  } else if (options.mode !== undefined) {
    // Use provided mode for new files
    targetMode = options.mode
    logForDebugging(`Setting permissions for new file: ${targetMode.toString(8)}`)
  }

  try {
    logForDebugging(`Writing to temp file: ${tempPath}`)

    // Create the temp file exclusively, with the mode if it is for a new file
    const handle = await open(
      tempPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        noFollow,
      !targetExists && options.mode !== undefined ? options.mode : undefined,
    )
    try {
      await handle.writeFile(content, { encoding: options.encoding })
      // For existing files, apply their permissions
      if (targetExists && targetMode !== undefined) {
        await handle.chmod(targetMode)
        logForDebugging(`Applied original permissions to temp file`)
      }
      await handle.sync()
    } finally {
      await handle.close()
    }
    logForDebugging(
      `Temp file written successfully, size: ${content.length} bytes`,
    )

    // Atomic rename (on POSIX systems, this is atomic)
    // On Windows, this will overwrite the destination if it exists
    logForDebugging(`Renaming ${tempPath} to ${targetPath}`)
    await fs.rename(tempPath, targetPath)
    logForDebugging(`File ${targetPath} written atomically`)
  } catch (atomicError) {
    logForDebugging(`Failed to write file atomically: ${atomicError}`, {
      level: 'error',
    })

    // Clean up temp file on error
    try {
      logForDebugging(`Cleaning up temp file: ${tempPath}`)
      await fs.unlink(tempPath)
    } catch (cleanupError) {
      logForDebugging(`Failed to clean up temp file: ${cleanupError}`)
    }

    // Fallback to non-atomic write
    logForDebugging(`Falling back to non-atomic write for ${targetPath}`)
    let handle: FileHandle
    try {
      handle = await open(
        targetPath,
        fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_TRUNC |
          noFollow,
        // Only set mode for new files
        !targetExists && options.mode !== undefined ? options.mode : undefined,
      )
    } catch (openError) {
      if (getErrnoCode(openError) === 'ELOOP') {
        throw new Error(
          `Refusing to write through symlink: ${targetPath} (O_NOFOLLOW)`,
        )
      }
      logForDebugging(`Non-atomic write also failed: ${openError}`)
      throw openError
    }
    try {
      await handle.writeFile(content, { encoding: options.encoding })
      await handle.sync()
      logForDebugging(
        `File ${targetPath} written successfully with non-atomic fallback`,
      )
    } finally {
      await handle.close()
    }
  }
}

export function getDesktopPath(): string {
  const platform = getPlatform()
  const homeDir = homedir()

  if (platform === 'macos') {
    return join(homeDir, 'Desktop')
  }

  if (platform === 'windows') {
    // For WSL, try to access Windows desktop
    const windowsHome = process.env.USERPROFILE
      ? process.env.USERPROFILE.replaceAll('\\', '/')
      : null

    if (windowsHome) {
      const wslPath = windowsHome.replace(/^[A-Z]:/, '')
      const desktopPath = `/mnt/c${wslPath}/Desktop`

      if (getFsImplementation().existsSync(desktopPath)) {
        return desktopPath
      }
    }

    // Fallback: try to find desktop in typical Windows user location
    try {
      const usersDir = '/mnt/c/Users'
      const userDirs = getFsImplementation().readdirSync(usersDir)

      for (const user of userDirs) {
        if (
          user.name === 'Public' ||
          user.name === 'Default' ||
          user.name === 'Default User' ||
          user.name === 'All Users'
        ) {
          continue
        }

        const potentialDesktopPath = join(usersDir, user.name, 'Desktop')

        if (getFsImplementation().existsSync(potentialDesktopPath)) {
          return potentialDesktopPath
        }
      }
    } catch (error) {
      logForDebugging(
        `Failed to enumerate /mnt/c/Users for Windows desktop path: ${error}`,
        { level: 'error' },
      )
    }
  }

  // Linux/unknown platform fallback
  const desktopPath = join(homeDir, 'Desktop')
  if (getFsImplementation().existsSync(desktopPath)) {
    return desktopPath
  }

  // If Desktop folder doesn't exist, fallback to home directory
  return homeDir
}

/**
 * Validates that a file size is within the specified limit.
 * Returns true if the file is within the limit, false otherwise.
 *
 * @param filePath The path to the file to validate
 * @param maxSizeBytes The maximum allowed file size in bytes
 * @returns true if file size is within limit, false otherwise
 */
export function isFileWithinReadSizeLimit(
  filePath: string,
  maxSizeBytes: number = MAX_OUTPUT_SIZE,
): boolean {
  try {
    const stats = getFsImplementation().statSync(filePath)
    return stats.size <= maxSizeBytes
  } catch {
    // If we can't stat the file, return false to indicate validation failure
    return false
  }
}

/**
 * Normalize a file path for comparison, handling platform differences.
 * On Windows, normalizes path separators and converts to lowercase for
 * case-insensitive comparison.
 */
export function normalizePathForComparison(filePath: string): string {
  // Use path.normalize() to clean up redundant separators and resolve . and ..
  let normalized = normalize(filePath)

  // On Windows, normalize for case-insensitive comparison:
  // - Convert forward slashes to backslashes (path.normalize only does this on actual Windows)
  // - Convert to lowercase (Windows paths are case-insensitive)
  if (getPlatform() === 'windows') {
    normalized = normalized.replaceAll('/', '\\').toLowerCase()
  }

  return normalized
}

/**
 * Compare two file paths for equality, handling Windows case-insensitivity.
 */
export function pathsEqual(path1: string, path2: string): boolean {
  return normalizePathForComparison(path1) === normalizePathForComparison(path2)
}
