/**
 * On-disk records of running MCP tasks, one JSON file per task under the
 * session's `mcp-tasks` directory.
 */
import { dirname, join } from 'path'
import {
  getOriginalCwd,
  getSessionId,
  getSessionProjectDir,
} from '../bootstrap/state.js'
import { getConfigFs } from './configFs.js'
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
  await getConfigFs().mkdir(dirname(path))
  await getConfigFs().write(path, jsonStringify(metadata))
}

export async function removeMcpTaskMetadata(taskId: string): Promise<void> {
  const path = getMcpTaskMetadataPath(taskId)
  try {
    await getConfigFs().delete(path)
  } catch (error) {
    if (isFsInaccessible(error)) return
    throw error
  }
}

export async function listMcpTaskMetadata(): Promise<McpTaskMetadata[]> {
  const dir = getMcpTasksDir()
  let entries: string[]
  try {
    entries = await getConfigFs().list(dir)
  } catch (error) {
    if (isFsInaccessible(error)) return []
    throw error
  }

  const results: McpTaskMetadata[] = []
  for (const entry of entries) {
    if (!entry.endsWith('.meta.json')) continue
    try {
      const content = await getConfigFs().read(join(dir, entry))
      results.push(jsonParse(content) as McpTaskMetadata)
    } catch (error) {
      logForDebugging(
        `listMcpTaskMetadata: skipping ${entry}: ${String(error)}`,
      )
    }
  }
  return results
}
