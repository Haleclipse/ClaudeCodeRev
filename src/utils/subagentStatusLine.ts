import { z } from 'zod/v4'
import { getProjectRoot } from '../bootstrap/state.js'
import { describeTeammateActivity } from '../components/tasks/taskStatusUtils.js'
import type { TaskState } from '../tasks/types.js'
import {
  buildChildProcessEnv,
  childEnvParamsFromHookInput,
} from './childProcessEnv.js'
import { getCwd } from './cwd.js'
import { logForDebugging } from './debug.js'
import { execFileNoThrowWithCwd } from './execFileNoThrow.js'
import {
  shouldAllowManagedHooksOnly,
  shouldDisableAllHooksIncludingManaged,
} from './hooks/hooksConfigSnapshot.js'
import { createBaseHookInput, shouldSkipHookDueToTrust } from './hooks.js'
import { lazySchema } from './lazySchema.js'
import { getPlatform } from './platform.js'
import {
  getSettingsAfterPluginLoad,
  getSettingsForSource,
} from './settings/settings.js'
import { getCachedPowerShellPath } from './shell/powershellDetection.js'
import { buildPowerShellArgs } from './shell/powershellProvider.js'
import { jsonParse, jsonStringify } from './slowOperations.js'
import { subprocessEnv } from './subprocessEnv.js'
import { findGitBashPath, windowsPathToPosixPath } from './windowsPaths.js'

const SUBAGENT_STATUS_LINE_TIMEOUT_MS = 5000

// One stdout line of the subagentStatusLine command.
const SubagentStatusLineRowSchema = lazySchema(() =>
  z.object({
    id: z.string(),
    content: z.string(),
  }),
)

// Columns reserved from the terminal width passed to the command.
export const SUBAGENT_STATUS_LINE_COLUMN_RESERVE = 4

const TOKEN_SAMPLE_WINDOW = 16

export type TaskDecorations = Record<string, { content: string }>

/**
 * Appends each task's current tokenCount to its sample list (keeping the last
 * TOKEN_SAMPLE_WINDOW) and drops tasks no longer in the list.
 */
export function updateTokenSamples(
  samples: Map<string, number[]>,
  tasks: readonly { id: string; tokenCount: number }[],
): void {
  const seen = new Set<string>()
  for (const { id, tokenCount } of tasks) {
    seen.add(id)
    let list = samples.get(id)
    if (!list) samples.set(id, (list = []))
    list.push(tokenCount)
    if (list.length > TOKEN_SAMPLE_WINDOW) {
      list.splice(0, list.length - TOKEN_SAMPLE_WINDOW)
    }
  }
  for (const id of samples.keys()) {
    if (!seen.has(id)) samples.delete(id)
  }
}

function getTaskLabel(task: TaskState): string | undefined {
  if ('label' in task && typeof task.label === 'string') return task.label
  if (task.type === 'local_agent') return task.progress?.summary
  if (task.type === 'local_bash' && task.kind !== 'monitor') return task.command
  if (task.type === 'local_workflow') return task.workflowName ?? task.summary
  if (task.type === 'remote_agent') return task.title
  if (task.type === 'in_process_teammate') return describeTeammateActivity(task)
  return undefined
}

export function getSubagentStatusLineCommand(): string | undefined {
  const config = shouldAllowManagedHooksOnly()
    ? getSettingsForSource('policySettings')?.subagentStatusLine
    : getSettingsAfterPluginLoad('subagentStatusLine')
  return config?.type === 'command' ? config.command : undefined
}

/**
 * Runs the subagentStatusLine command once for the given tasks. stdin is a
 * JSON object (base hook input + columns + tasks); each stdout line is a
 * {id, content} JSON object. Returns the decorations keyed by task id.
 */
export async function runSubagentStatusLine(
  tasks: readonly TaskState[],
  columns: number,
  agentNames: Map<string, string>,
  tokenSamples: Map<string, number[]>,
): Promise<TaskDecorations> {
  if (shouldDisableAllHooksIncludingManaged()) return {}
  if (shouldSkipHookDueToTrust()) {
    logForDebugging(
      'Skipping subagentStatusLine execution - workspace trust not accepted',
    )
    return {}
  }
  const command = getSubagentStatusLineCommand()
  if (command === undefined || tasks.length === 0) return {}

  const cwd = getCwd()
  const input = {
    ...createBaseHookInput(),
    columns,
    tasks: tasks.map(task => ({
      id: task.id,
      name: agentNames.get(task.id),
      type: task.type,
      status: task.status,
      description: task.description,
      label: getTaskLabel(task) || task.description,
      startTime: task.startTime,
      tokenCount:
        (task as { progress?: { tokenCount?: number } }).progress
          ?.tokenCount ?? 0,
      tokenSamples: tokenSamples.get(task.id) ?? [],
      cwd: (task as { cwd?: string }).cwd ?? cwd,
    })),
  }
  const isWindows = getPlatform() === 'windows'
  const gitBashPath = isWindows ? findGitBashPath() : null
  // Without Git Bash, Windows runs the command through PowerShell
  const powerShellPath =
    isWindows && !gitBashPath ? await getCachedPowerShellPath() : null
  const toCommandPath =
    isWindows && gitBashPath ? windowsPathToPosixPath : (path: string) => path
  const envVars = {
    ...subprocessEnv(),
    ...buildChildProcessEnv(childEnvParamsFromHookInput(input)),
    CLAUDE_PROJECT_DIR: toCommandPath(getProjectRoot()),
  }
  const execOptions = {
    cwd,
    env: envVars,
    timeout: SUBAGENT_STATUS_LINE_TIMEOUT_MS,
    input: jsonStringify(input),
    preserveOutputOnError: true,
  }
  const result = powerShellPath
    ? await execFileNoThrowWithCwd(
        powerShellPath,
        buildPowerShellArgs(command),
        { ...execOptions },
      )
    : await execFileNoThrowWithCwd(command, [], {
        shell: isWindows ? (gitBashPath ?? true) : true,
        ...execOptions,
      })
  if (result.code !== 0) {
    logForDebugging(
      `subagentStatusLine exited ${result.code}: ${result.error ?? result.stderr}`,
      { level: 'error' },
    )
    return {}
  }

  const decorations: TaskDecorations = {}
  for (const line of result.stdout.split('\n')) {
    if (!line.trim()) continue
    let parsed: unknown
    try {
      parsed = jsonParse(line)
    } catch {
      logForDebugging(`subagentStatusLine emitted non-JSON line: ${line}`, {
        level: 'error',
      })
      continue
    }
    const row = SubagentStatusLineRowSchema().safeParse(parsed)
    if (!row.success) {
      logForDebugging(
        `subagentStatusLine emitted invalid schema: ${row.error.message}`,
        { level: 'error' },
      )
      continue
    }
    decorations[row.data.id] = { content: row.data.content }
  }
  return decorations
}
