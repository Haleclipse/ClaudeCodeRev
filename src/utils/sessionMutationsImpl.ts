/**
 * renameSession / tagSession / deleteSession for the Agent SDK on the local
 * transcript files.
 */

import { constants } from 'fs'
import { open, readdir, rm, stat } from 'fs/promises'
import { join } from 'path'
import { getErrnoCode } from './errors.js'
import { getWorktreePathsPortable } from './getWorktreePathsPortable.js'
import { recursivelySanitizeUnicode } from './sanitization.js'
import {
  canonicalizePath,
  getProjectsDir,
  listProjectDirCandidates,
  validateUuid,
} from './sessionStoragePortable.js'
import { jsonStringify } from './slowOperations.js'

export async function renameSessionImpl(
  sessionId: string,
  title: string,
  options: { dir?: string } = {},
): Promise<void> {
  if (!validateUuid(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}`)
  }
  if (!title.trim()) throw new Error('title must be non-empty')
  const line =
    jsonStringify({
      type: 'custom-title',
      customTitle: title.trim(),
      sessionId,
    }) + '\n'
  await appendToSessionFile(sessionId, line, options)
}

export async function tagSessionImpl(
  sessionId: string,
  tag: string | null,
  options: { dir?: string } = {},
): Promise<void> {
  if (!validateUuid(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}`)
  }
  if (tag !== null) {
    const sanitized = recursivelySanitizeUnicode(tag).trim()
    if (!sanitized) {
      throw new Error('tag must be non-empty (use null to clear)')
    }
    tag = sanitized
  }
  const line = jsonStringify({ type: 'tag', tag: tag ?? '', sessionId }) + '\n'
  await appendToSessionFile(sessionId, line, options)
}

export async function deleteSessionImpl(
  sessionId: string,
  options: { dir?: string } = {},
): Promise<void> {
  if (!validateUuid(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}`)
  }
  for (const projectDir of await getSessionDirCandidates(options)) {
    const filePath = join(projectDir, `${sessionId}.jsonl`)
    let size: number
    try {
      ;({ size } = await stat(filePath))
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      throw error
    }
    if (size === 0) continue
    await rm(filePath, { force: true })
    // The subagent transcripts live in a directory named after the session
    await rm(join(projectDir, sessionId), { recursive: true, force: true })
    return
  }
  throw new Error(
    options.dir
      ? `Session ${sessionId} not found in project directory for ${options.dir}`
      : `Session ${sessionId} not found in any project directory`,
  )
}

async function getSessionDirCandidates(options: {
  dir?: string
}): Promise<string[]> {
  if (options.dir) {
    const canonical = await canonicalizePath(options.dir)
    const candidates = await listProjectDirCandidates(canonical)
    let worktreePaths: string[]
    try {
      worktreePaths = await getWorktreePathsPortable(canonical)
    } catch {
      worktreePaths = []
    }
    for (const worktreePath of worktreePaths) {
      if (worktreePath === canonical) continue
      candidates.push(...(await listProjectDirCandidates(worktreePath)))
    }
    return candidates
  }
  const projectsDir = getProjectsDir()
  try {
    const entries = await readdir(projectsDir, { withFileTypes: true })
    return entries
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .map(entry => join(projectsDir, entry.name))
  } catch {
    return []
  }
}

async function appendToSessionFile(
  sessionId: string,
  line: string,
  options: { dir?: string },
): Promise<void> {
  const fileName = `${sessionId}.jsonl`
  if (options.dir) {
    const canonical = await canonicalizePath(options.dir)
    for (const projectDir of await listProjectDirCandidates(canonical)) {
      if (await appendToExistingFile(join(projectDir, fileName), line)) return
    }
    let worktreePaths: string[]
    try {
      worktreePaths = await getWorktreePathsPortable(canonical)
    } catch {
      worktreePaths = []
    }
    for (const worktreePath of worktreePaths) {
      if (worktreePath === canonical) continue
      for (const projectDir of await listProjectDirCandidates(worktreePath)) {
        if (await appendToExistingFile(join(projectDir, fileName), line)) return
      }
    }
    throw new Error(
      `Session ${sessionId} not found in project directory for ${options.dir}`,
    )
  }
  const projectsDir = getProjectsDir()
  let projectNames: string[]
  try {
    projectNames = await readdir(projectsDir)
  } catch {
    throw new Error(`Session ${sessionId} not found (no projects directory)`)
  }
  for (const projectName of projectNames) {
    if (
      await appendToExistingFile(
        join(projectsDir, projectName, fileName),
        line,
      )
    ) {
      return
    }
  }
  throw new Error(`Session ${sessionId} not found in any project directory`)
}

/**
 * Append to a transcript without creating it. False when the file is missing
 * or empty.
 */
async function appendToExistingFile(
  filePath: string,
  line: string,
): Promise<boolean> {
  let handle
  try {
    handle = await open(filePath, constants.O_WRONLY | constants.O_APPEND)
  } catch (error) {
    const code = getErrnoCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
  try {
    const { size } = await handle.stat()
    if (size === 0) return false
    const position = undefined
    await handle.write(line, position, 'utf8')
    return true
  } finally {
    await handle.close()
  }
}
