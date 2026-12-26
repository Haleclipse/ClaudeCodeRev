import { createReadStream } from 'fs'
import { readdir, rm, stat } from 'fs/promises'
import { join, resolve, sep } from 'path'
import React from 'react'
import { createInterface } from 'readline'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { Select } from '../../components/CustomSelect/index.js'
import { Box, render, Text } from '../../ink.js'
import { KeybindingSetup } from '../../keybindings/KeybindingProviderSetup.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import { AppStateProvider } from '../../state/AppState.js'
import { atomicWriteFile } from '../../utils/atomicWrite.js'
import { deleteProjectConfig, getGlobalConfig } from '../../utils/config.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { isENOENT } from '../../utils/errors.js'
import { findCanonicalGitRoot } from '../../utils/git.js'
import { normalizePathForConfigKey } from '../../utils/path.js'
import {
  canonicalizePath,
  getProjectsDir,
  listProjectDirCandidates,
  sanitizePath,
} from '../../utils/sessionStoragePortable.js'
import { jsonParse } from '../../utils/slowOperations.js'
import { getTasksDir } from '../../utils/tasks.js'
import { cliError, cliOk, cliWarn } from '../exit.js'

const SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type PurgeItem = {
  path: string
  kind: 'file' | 'dir' | 'config-key' | 'history-lines'
  reason: string
  /** history-lines: the directories whose prompts are removed */
  matchPaths?: Set<string>
}

type PurgePlan = {
  items: PurgeItem[]
  warnings: string[]
}

type SelectOption = {
  label: string
  value: string
  description?: string
}

function writeLine(line = ''): void {
  process.stdout.write(`${line}\n`)
}

/** True only for a y / yes answer */
function confirm(question: string): Promise<boolean> {
  let done: (answer: boolean) => void = () => {}
  const answered = new Promise<boolean>(resolve => {
    done = resolve
  })
  const lines = createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  lines.question(`${question} [y/N] `, answer => {
    lines.close()
    const reply = answer.trim().toLowerCase()
    done(reply === 'y' || reply === 'yes')
  })
  return answered
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** Shows one selection screen; null when it is cancelled */
async function promptSelect(
  title: string,
  options: SelectOption[],
  defaultValue?: string,
): Promise<string | null> {
  let done: (value: string | null) => void = () => {}
  const selected = new Promise<string | null>(resolve => {
    done = resolve
  })
  const { unmount, waitUntilExit } = await render(
    <AppStateProvider>
      <KeybindingSetup>
        <Box flexDirection="column" gap={1} paddingY={1}>
          <Text bold>{title}</Text>
          <Select
            options={options}
            defaultValue={defaultValue}
            visibleOptionCount={10}
            onChange={value => {
              done(value)
              unmount()
            }}
            onCancel={() => {
              done(null)
              unmount()
            }}
          />
        </Box>
      </KeybindingSetup>
    </AppStateProvider>,
    { exitOnCtrlC: false },
  )
  await waitUntilExit()
  return selected
}

function getConfigProjectPaths(): string[] {
  return Object.keys(getGlobalConfig().projects ?? {})
}

async function selectProject(): Promise<string | null> {
  const cwd = resolve(getOriginalCwd())
  const projectPaths = getConfigProjectPaths()
  const listed = new Set([cwd])
  const options: SelectOption[] = [
    { label: cwd, value: cwd, description: 'current directory' },
  ]
  for (const projectPath of projectPaths) {
    if (listed.has(projectPath)) continue
    listed.add(projectPath)
    options.push({ label: projectPath, value: projectPath })
  }
  return promptSelect('Select a project to purge:', options, cwd)
}

/** True when the path is one of the directories or below one */
function isInDirectories(path: string, directories: Set<string>): boolean {
  for (const directory of directories) {
    if (path === directory || path.startsWith(directory + sep)) return true
  }
  return false
}

function isHistoryLineOf(line: string, directories: Set<string>): boolean {
  if (!line) return false
  try {
    const entry = jsonParse(line)
    return (
      typeof entry.project === 'string' &&
      isInDirectories(entry.project, directories)
    )
  } catch {
    return false
  }
}

/**
 * Ownership check for a transcript directory found by name prefix: the first
 * cwd recorded in the first 50 lines of a transcript, in name order, decides.
 */
async function isTranscriptDirOf(
  transcriptDir: string,
  directories: Set<string>,
): Promise<boolean> {
  let files: string[]
  try {
    files = (await readdir(transcriptDir))
      .filter(file => file.endsWith('.jsonl'))
      .sort()
  } catch {
    return false
  }
  for (const file of files) {
    const stream = createReadStream(join(transcriptDir, file), {
      encoding: 'utf8',
    })
    const lines = createInterface({ input: stream, crlfDelay: Infinity })
    let lineCount = 0
    try {
      for await (const line of lines) {
        if (++lineCount > 50) break
        try {
          const entry = jsonParse(line)
          if (typeof entry.cwd === 'string') {
            return isInDirectories(entry.cwd, directories)
          }
        } catch {}
      }
    } catch {
    } finally {
      lines.close()
      stream.close()
    }
  }
  return false
}

/**
 * Counts the history.jsonl lines whose project is in one of the directories;
 * in "filter" mode also rewrites the file without them. 0 when the file does
 * not exist.
 */
export async function scanHistoryFile(
  historyPath: string,
  directories: Set<string>,
  mode: 'count' | 'filter',
): Promise<number> {
  const lines = createInterface({
    input: createReadStream(historyPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  })
  const kept: string[] = []
  let matched = 0
  try {
    for await (const line of lines) {
      if (isHistoryLineOf(line, directories)) matched++
      else if (mode === 'filter') kept.push(line)
    }
  } catch (error) {
    if (isENOENT(error)) return 0
    throw error
  }
  if (mode === 'filter' && matched > 0) {
    await atomicWriteFile(
      historyPath,
      kept.length ? `${kept.join('\n')}\n` : '',
    )
  }
  return matched
}

/** Session ids of the transcripts in a project directory */
async function listSessionIds(transcriptDir: string): Promise<string[]> {
  let files: string[]
  try {
    files = await readdir(transcriptDir)
  } catch {
    return []
  }
  return files
    .filter(file => file.endsWith('.jsonl'))
    .map(file => file.slice(0, -6))
    .filter(id => SESSION_ID_RE.test(id))
}

async function collectProjectPlan(path: string): Promise<PurgePlan> {
  const configDir = getClaudeConfigHomeDir()
  const projectPath = resolve(path)
  const realProjectPath = await canonicalizePath(projectPath)
  const directories = new Set([projectPath, realProjectPath])
  // Canonical git roots are matched against config keys only
  const gitRoots: string[] = []
  try {
    await stat(projectPath)
    for (const directory of directories) {
      const gitRoot = findCanonicalGitRoot(directory)
      if (gitRoot) gitRoots.push(gitRoot)
    }
  } catch {}

  const items: PurgeItem[] = []
  const warnings: string[] = []
  const transcriptDirs = new Set<string>()
  for (const directory of directories) {
    for (const candidate of await listProjectDirCandidates(directory)) {
      transcriptDirs.add(candidate)
    }
  }
  // Directories of sessions started below the project
  const projectsDir = getProjectsDir()
  const prefixes = [...directories].map(
    directory => sanitizePath(directory) + '-',
  )
  try {
    for (const entry of await readdir(projectsDir, { withFileTypes: true })) {
      const entryPath = join(projectsDir, entry.name)
      if (
        entry.isDirectory() &&
        !transcriptDirs.has(entryPath) &&
        prefixes.some(prefix => entry.name.startsWith(prefix)) &&
        (await isTranscriptDirOf(entryPath, directories))
      ) {
        transcriptDirs.add(entryPath)
      }
    }
  } catch {}

  const projectDirs = [...transcriptDirs]
  const sessionIds = new Set<string>()
  for (const projectDir of projectDirs) {
    for (const id of await listSessionIds(projectDir)) sessionIds.add(id)
  }
  for (const id of sessionIds) {
    const tasksDir = getTasksDir(id)
    if (await pathExists(tasksDir)) {
      items.push({
        path: tasksDir,
        kind: 'dir',
        reason: `tasks for session ${id}`,
      })
    }
    const debugLog = join(configDir, 'debug', `${id}.txt`)
    if (await pathExists(debugLog)) {
      items.push({
        path: debugLog,
        kind: 'file',
        reason: `debug log for session ${id}`,
      })
    }
    const fileHistory = join(configDir, 'file-history', id)
    if (await pathExists(fileHistory)) {
      items.push({
        path: fileHistory,
        kind: 'dir',
        reason: `file edit history for session ${id}`,
      })
    }
  }
  for (const projectDir of projectDirs) {
    items.push({
      path: projectDir,
      kind: 'dir',
      reason: 'project transcripts (.jsonl) and memory/',
    })
  }

  const toConfigKey = (key: string) =>
    normalizePathForConfigKey(key).replace(/\/+$/, '') || '/'
  const config = getGlobalConfig()
  const configKeys = new Set([...directories, ...gitRoots].map(toConfigKey))
  for (const key of Object.keys(config.projects ?? {})) {
    if (configKeys.has(toConfigKey(key))) {
      items.push({
        path: key,
        kind: 'config-key',
        reason: 'project entry in ~/.claude.json (trust, history, MCP servers)',
      })
    }
  }

  const historyPath = join(configDir, 'history.jsonl')
  const promptCount = await scanHistoryFile(historyPath, directories, 'count')
  if (promptCount > 0) {
    items.push({
      path: historyPath,
      kind: 'history-lines',
      reason: `${promptCount} prompt(s) typed in this project`,
      matchPaths: directories,
    })
  }

  if (await pathExists(join(configDir, 'shell-snapshots'))) {
    warnings.push(
      'shell-snapshots/ are not project-scoped and will not be touched',
    )
  }
  const backupsDir = join(configDir, 'backups')
  if (await pathExists(backupsDir)) {
    warnings.push(
      `backups/ may still contain this project entry in old .claude.json snapshots (${backupsDir}); at most 5 are kept and they rotate out automatically`,
    )
  }
  return { items, warnings }
}

async function collectAllProjectsPlan(): Promise<PurgePlan> {
  const configDir = getClaudeConfigHomeDir()
  const items: PurgeItem[] = []
  const warnings: string[] = []
  const stateDirs = [
    ['projects', 'all project transcripts (.jsonl) and memory/'],
    ['tasks', 'all session task lists'],
    ['debug', 'all session debug logs'],
    ['file-history', 'all session file edit history'],
  ] as const
  for (const [name, reason] of stateDirs) {
    const stateDir = join(configDir, name)
    if (await pathExists(stateDir)) {
      items.push({ path: stateDir, kind: 'dir', reason })
    }
  }
  const historyPath = join(configDir, 'history.jsonl')
  if (await pathExists(historyPath)) {
    items.push({
      path: historyPath,
      kind: 'file',
      reason: 'prompt history across all projects',
    })
  }
  for (const key of getConfigProjectPaths()) {
    items.push({
      path: key,
      kind: 'config-key',
      reason: 'project entry in ~/.claude.json (trust, history, MCP servers)',
    })
  }

  if (await pathExists(join(configDir, 'shell-snapshots'))) {
    warnings.push(
      'shell-snapshots/ are not project-scoped and will not be touched',
    )
  }
  const backupsDir = join(configDir, 'backups')
  if (await pathExists(backupsDir)) {
    warnings.push(
      `backups/ may still contain project entries in old .claude.json snapshots (${backupsDir}); at most 5 are kept and they rotate out automatically`,
    )
  }
  return { items, warnings }
}

async function purgeItem(item: PurgeItem): Promise<void> {
  switch (item.kind) {
    case 'config-key':
      deleteProjectConfig(item.path)
      return
    case 'history-lines':
      await scanHistoryFile(item.path, item.matchPaths ?? new Set(), 'filter')
      return
    case 'file':
    case 'dir':
      await rm(item.path, { recursive: item.kind === 'dir', force: true })
      return
  }
}

function formatPurgeItem(item: PurgeItem): string {
  let target
  switch (item.kind) {
    case 'config-key':
      target = `config: projects["${item.path}"]`
      break
    case 'history-lines':
      target = `filter: ${item.path}`
      break
    case 'file':
    case 'dir':
      target = `${item.kind}:    ${item.path}`
      break
  }
  return `${target}\n           ${item.reason}`
}

function printPurgePlan(
  title: string,
  items: PurgeItem[],
  warnings: string[],
): void {
  writeLine(`\nPurge plan for ${title}:\n`)
  for (const item of items) writeLine(`  ${formatPurgeItem(item)}`)
  if (warnings.length) {
    writeLine()
    for (const warning of warnings) cliWarn(warning)
  }
}

export async function purgeProjectHandler(
  path: string | undefined,
  options: {
    dryRun?: boolean
    yes?: boolean
    interactive?: boolean
    all?: boolean
  },
): Promise<void> {
  if (options.all) {
    if (path) cliError('Cannot specify both a path and --all.')
    if (options.interactive) {
      cliError('Cannot use -i/--interactive with --all.')
    }
    const { items, warnings } = await collectAllProjectsPlan()
    if (items.length === 0) {
      logFeatureBad('cli_purge_project', 'cli_purge_project_nothing_found')
      cliError(
        `No Claude Code project state found under ${getClaudeConfigHomeDir()}.`,
      )
    }
    printPurgePlan('all projects', items, warnings)
    if (options.dryRun) {
      cliOk(`Dry run: ${items.length} item(s) would be deleted.`)
    }
    if (!options.yes) {
      const confirmed = await confirm(
        `Delete ${items.length} item(s) for ALL projects? This cannot be undone.`,
      )
      if (!confirmed) cliError('Aborted.')
    }
    for (const item of items) await purgeItem(item)
    logFeatureOk('cli_purge_project')
    cliOk(`Purged ${items.length} item(s) across all projects.`)
  }

  let projectPath: string
  if (path) {
    projectPath = resolve(path)
  } else {
    const selected = await selectProject()
    if (selected === null) cliError('Aborted.')
    projectPath = selected
  }
  const { items, warnings } = await collectProjectPlan(projectPath)
  if (items.length === 0) {
    logFeatureBad('cli_purge_project', 'cli_purge_project_nothing_found')
    cliError(
      `No Claude Code project state found for ${projectPath} under ${getClaudeConfigHomeDir()}.`,
    )
  }
  printPurgePlan(projectPath, items, warnings)
  if (options.dryRun) {
    cliOk(`Dry run: ${items.length} item(s) would be deleted.`)
  }

  if (options.interactive) {
    let deleted = 0
    let deleteRemaining = false
    for (const [index, item] of items.entries()) {
      let choice = 'delete'
      if (!deleteRemaining) {
        choice =
          (await promptSelect(
            `[${index + 1}/${items.length}] ${formatPurgeItem(item)}`,
            [
              { label: 'Delete', value: 'delete' },
              { label: 'Skip', value: 'skip' },
              { label: 'Delete this and all remaining', value: 'all' },
              { label: 'Abort', value: 'abort' },
            ],
          )) ?? 'abort'
      }
      if (choice === 'abort') cliError(`Aborted. ${deleted} item(s) deleted.`)
      if (choice === 'skip') continue
      if (choice === 'all') deleteRemaining = true
      await purgeItem(item)
      deleted++
    }
    logFeatureOk('cli_purge_project')
    cliOk(`Purged ${deleted}/${items.length} item(s) for ${projectPath}.`)
  }

  if (!options.yes) {
    const confirmed = await confirm(
      `Delete ${items.length} item(s) for ${projectPath}? This cannot be undone.`,
    )
    if (!confirmed) cliError('Aborted.')
  }
  for (const item of items) await purgeItem(item)
  logFeatureOk('cli_purge_project')
  cliOk(`Purged ${items.length} item(s) for ${projectPath}.`)
}
