/**
 * On-disk records of running MCP tasks, one JSON file per task under the
 * session's `mcp-tasks` directory.
 */
import type { Dirent } from 'fs'
import { mkdir, readdir, readFile, unlink, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import {
  getOriginalCwd,
  getSessionId,
  getSessionProjectDir,
} from '../bootstrap/state.js'
import { logForDebugging } from './debug.js'
import { isFsInaccessible } from './errors.js'
import { getProjectDir } from './sessionStoragePortable.js'
import { jsonParse, jsonStringify } from './slowOperations.js'

export type McpTaskMetadata = {
  taskId: string
  serverName: string
  toolName: string
  mcpTaskId: string
  pollIntervalMs?: number
  spawnedAt: number
  toolUseId?: string
}

function getMcpTasksDir(): string {
  const projectDir = getSessionProjectDir() ?? getProjectDir(getOriginalCwd())
  return join(projectDir, getSessionId(), 'mcp-tasks')
}

function getMcpTaskMetadataPath(taskId: string): string {
  return join(getMcpTasksDir(), `mcp-task-${taskId}.meta.json`)
}

export async function writeMcpTaskMetadata(
  taskId: string,
  metadata: McpTaskMetadata,
): Promise<void> {
  const path = getMcpTaskMetadataPath(taskId)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, jsonStringify(metadata))
}

export async function removeMcpTaskMetadata(taskId: string): Promise<void> {
  const path = getMcpTaskMetadataPath(taskId)
  try {
    await unlink(path)
  } catch (error) {
    if (isFsInaccessible(error)) return
    throw error
  }
}

export async function listMcpTaskMetadata(): Promise<McpTaskMetadata[]> {
  const dir = getMcpTasksDir()
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isFsInaccessible(error)) return []
    throw error
  }

  const results: McpTaskMetadata[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue
    try {
      const content = await readFile(join(dir, entry.name), 'utf-8')
      results.push(jsonParse(content) as McpTaskMetadata)
    } catch (error) {
      logForDebugging(
        `listMcpTaskMetadata: skipping ${entry.name}: ${String(error)}`,
      )
    }
  }
  return results
}
