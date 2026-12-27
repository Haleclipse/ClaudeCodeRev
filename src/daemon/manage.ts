// `claude daemon list / scheduled / assistant / remote-control`
import { basename, resolve } from 'path'
import { parseScheduleInput } from '../utils/cron.js'
import { getCwd } from '../utils/cwd.js'
import { canonicalizePath } from '../utils/sessionStoragePortable.js'
import { jsonStringify } from '../utils/slowOperations.js'
import { readDaemonConfig } from './daemonConfig.js'
import { getDaemonConfigPath } from './files.js'
import { isServiceInstalled } from './launchd.js'
import { removeAssistantEntry } from './workers/assistant.js'
import {
  removeRemoteControlEntry,
  upsertRemoteControlEntry,
} from './workers/remoteControl.js'
import {
  listScheduledTasks,
  removeScheduledTask,
  SCHEDULED_PERMISSION_MODES,
  type ScheduledTask,
  upsertScheduledTask,
} from './workers/scheduled.js'

type AssistantConfigEntry = { dir: string; name?: string }

type ScheduledPermissionMode = ScheduledTask['permissionMode']

type KindArgs = {
  action: 'list' | 'add' | 'remove'
  removeTarget: string | undefined
  flags: Map<string, string>
  json: boolean
}

type DaemonEntry = {
  kind: 'assistant' | 'remote-control' | 'scheduled'
  id?: string
  name?: string
  dir: string
  spawnMode?: string
  enabled?: boolean
  cron?: string
}

function printLine(message: string): void {
  process.stdout.write(message + '\n')
}

function printError(message: string): void {
  process.stderr.write(message + '\n')
}

function fail(message: string): never {
  printError(message)
  process.exit(1)
}

/**
 * `claude daemon <kind> <add|remove|list> [--flag value]`. The first argument
 * without a leading `-` is the action, `list` when there is none.
 */
export function parseKindArgs(kind: string, argv: string[]): KindArgs {
  let removeTarget: string | undefined
  const flags = new Map<string, string>()
  let json = false
  // The action is the first argument that is neither a flag nor its value
  let actionIndex = -1
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith('-')) {
      actionIndex = i
      break
    }
    if (arg !== '--json' && arg.startsWith('--') && !arg.includes('=')) i++
  }
  const word = actionIndex === -1 ? undefined : argv[actionIndex]
  let action: KindArgs['action']
  if (word === undefined || word === 'list') action = 'list'
  else if (word === 'add' || word === 'remove') action = word
  else {
    fail(
      `unknown action '${word}' — expected: claude daemon ${kind} <add|remove|list>`,
    )
  }
  const options =
    actionIndex === -1
      ? argv
      : [...argv.slice(0, actionIndex), ...argv.slice(actionIndex + 1)]
  for (let i = 0; i < options.length; i++) {
    const arg = options[i]!
    if (arg === '--json') {
      json = true
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const name = eq !== -1 ? arg.slice(2, eq) : arg.slice(2)
      if (name === 'add' || name === 'remove') {
        fail(
          `'${arg}' is no longer supported — use: claude daemon ${kind} <add|remove|list>`,
        )
      }
      flags.set(name, eq !== -1 ? arg.slice(eq + 1) : (options[++i] ?? ''))
    } else if (action === 'remove' && removeTarget === undefined) {
      removeTarget = arg
    } else {
      fail(
        `unknown option '${arg}' — expected: claude daemon ${kind} <add|remove|list>`,
      )
    }
  }
  return { action, removeTarget, flags, json }
}

/** Changes to daemon.json require the background service to be installed. */
async function requireService(): Promise<void> {
  if (!(await isServiceInstalled())) {
    fail(
      'daemon service is not installed (service install is disabled in this version; the daemon runs on demand)',
    )
  }
}

async function loadConfigOrFail(jsonPath: string) {
  const result = await readDaemonConfig(jsonPath)
  if (!result.ok) fail((result as { error: string }).error)
  return result.config
}

async function collectEntries(jsonPath: string): Promise<DaemonEntry[]> {
  const config = await loadConfigOrFail(jsonPath)
  const entries: DaemonEntry[] = []
  const assistants =
    (config as { assistant?: AssistantConfigEntry[] }).assistant ?? []
  for (const assistant of assistants) {
    entries.push({
      kind: 'assistant',
      dir: assistant.dir,
      name: assistant.name ?? basename(assistant.dir),
    })
  }
  const servers = config.remoteControl ?? []
  for (const server of servers) {
    entries.push({
      kind: 'remote-control',
      dir: server.dir,
      name: server.name ?? basename(server.dir),
      spawnMode: server.spawnMode ?? 'same-dir',
    })
  }
  const tasks = await listScheduledTasks(jsonPath)
  for (const task of tasks) {
    entries.push({
      kind: 'scheduled',
      id: task.id,
      dir: task.directory,
      enabled: task.enabled,
      cron: task.cron,
    })
  }
  return entries
}

function printEntries(entries: DaemonEntry[]): void {
  if (entries.length === 0) {
    printLine('(no entries)')
    return
  }
  const header = ['kind', 'name/id', 'dir', 'extra']
  const rows = entries.map(entry => [
    entry.kind,
    entry.id ?? entry.name ?? '',
    entry.dir,
    entry.kind === 'scheduled'
      ? `${entry.cron ?? ''}${entry.enabled === false ? ' (disabled)' : ''}`
      : entry.kind === 'remote-control'
        ? (entry.spawnMode ?? '')
        : '',
  ])
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map(row => row[column]!.length)),
  )
  const formatRow = (cells: string[]) =>
    cells.map((cell, column) => cell.padEnd(widths[column]!)).join('  ')
  printLine(formatRow(header))
  printLine(widths.map(width => '-'.repeat(width)).join('  '))
  for (const row of rows) printLine(formatRow(row))
}

async function handleScheduled(
  args: KindArgs,
  jsonPath: string,
): Promise<void> {
  if (args.action === 'list') {
    const tasks = await listScheduledTasks(jsonPath)
    if (args.json) {
      printLine(jsonStringify(tasks, null, 2))
      return
    }
    const entries = tasks.map(task => ({
      kind: 'scheduled' as const,
      id: task.id,
      dir: task.directory,
      enabled: task.enabled,
      cron: task.cron,
    }))
    printEntries(entries)
    return
  }

  if (args.action === 'remove') {
    if (!args.removeTarget) {
      fail('usage: claude daemon scheduled remove <task-id>')
    }
    await requireService()
    if (!(await removeScheduledTask(args.removeTarget, jsonPath))) {
      fail(`No scheduled task with id "${args.removeTarget}"`)
    }
    printLine(`removed ${args.removeTarget}`)
    return
  }

  await requireService()
  if (args.flags.has('id') && !args.flags.get('id')) {
    fail('--id requires a non-empty value')
  }
  if (args.flags.has('model') && !args.flags.get('model')) {
    fail('--model requires a non-empty value')
  }
  function isPermissionMode(value: string): value is ScheduledPermissionMode {
    return (SCHEDULED_PERMISSION_MODES as readonly string[]).includes(value)
  }
  if (
    args.flags.has('permission-mode') &&
    !isPermissionMode(args.flags.get('permission-mode') ?? '')
  ) {
    fail(
      `--permission-mode must be one of ${SCHEDULED_PERMISSION_MODES.join(', ')}`,
    )
  }
  const prompt = args.flags.get('prompt')
  const idFlag = args.flags.get('id')
  const dirFlag = args.flags.get('dir')
  const flagDir = resolve(dirFlag ?? getCwd())
  if (!idFlag && !prompt) {
    fail('--prompt is required (or pass --id to update an existing task)')
  }
  const id = idFlag ?? buildTaskId(flagDir, prompt!)
  const tasks = await listScheduledTasks(jsonPath)
  const existing = tasks.find(task => task.id === id)
  const nextPrompt = prompt ?? existing?.prompt
  const cronInput = args.flags.get('cron') ?? existing?.cron
  if (!nextPrompt) fail('--prompt is required')
  if (!cronInput) fail('--cron is required')
  const schedule = parseScheduleInput(cronInput)
  if (schedule.error !== undefined) {
    fail(`invalid --cron '${cronInput}': ${schedule.error}`)
  }
  const cron = schedule.cron!
  const directory = dirFlag
    ? resolve(dirFlag)
    : (existing?.directory ?? resolve(getCwd()))
  const permissionMode =
    (args.flags.get('permission-mode') as
      | ScheduledPermissionMode
      | undefined) ??
    existing?.permissionMode ??
    'dontAsk'
  const model = args.flags.get('model') ?? existing?.model ?? undefined
  const { isPathTrusted } = await import('../utils/config.js')
  if (!isPathTrusted(directory)) {
    fail(
      `${directory} is not a trusted directory — run \`claude\` there once and accept the trust dialog.`,
    )
  }
  const task = {
    ...(existing && {
      enabled: existing.enabled,
      runTimeoutMinutes: existing.runTimeoutMinutes,
      maxQueued: existing.maxQueued,
    }),
    id,
    cron,
    prompt: nextPrompt,
    directory,
    permissionMode,
    ...(model && { model }),
  }
  await upsertScheduledTask(task, jsonPath)
  if (existing) printLine(`updated scheduled task '${id}'`)
  else printLine(`added scheduled task '${id}'`)
}

/** slug(directory name) + slug(first four words of the prompt). */
function buildTaskId(dir: string, prompt: string): string {
  const slug = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
  const dirSlug = slug(basename(dir))
  const promptSlug = slug(prompt.split(/\s+/).slice(0, 4).join(' '))
  const id = [dirSlug, promptSlug].filter(Boolean).join('-')
  return id || 'task'
}

async function handleAssistant(
  args: KindArgs,
  jsonPath: string,
): Promise<void> {
  if (args.action === 'list') {
    const config = await loadConfigOrFail(jsonPath)
    const assistants =
      (config as { assistant?: AssistantConfigEntry[] }).assistant ?? []
    if (args.json) {
      printLine(jsonStringify(assistants, null, 2))
      return
    }
    printEntries(
      assistants.map(assistant => ({
        kind: 'assistant',
        dir: assistant.dir,
        name: assistant.name ?? basename(assistant.dir),
      })),
    )
    return
  }

  if (args.action === 'remove') {
    if (!args.removeTarget) {
      fail('usage: claude daemon assistant remove <name-or-dir>')
    }
    await requireService()
    const dir = await matchAssistantTarget(args.removeTarget, jsonPath)
    await removeAssistantEntry(dir, jsonPath)
    printLine(`removed ${dir}`)
    return
  }

  await requireService()
  const dir = await canonicalizePath(
    resolve(args.flags.get('dir') ?? getCwd()),
  )
  const name = args.flags.get('name')
  const permissionMode = args.flags.get('permission-mode')
  const model = args.flags.has('model')
    ? args.flags.get('model') || null
    : undefined
  fail('`claude daemon assistant add` is not available in this build')
}

export async function matchAssistantTarget(
  target: string,
  jsonPath: string,
): Promise<string> {
  const config = await loadConfigOrFail(jsonPath)
  const assistants =
    (config as { assistant?: AssistantConfigEntry[] }).assistant ?? []
  const byName = assistants.filter(
    a => (a.name ?? basename(a.dir)) === target,
  )
  if (byName.length === 1) return byName[0]!.dir
  if (byName.length > 1) {
    fail(
      `ambiguous: multiple assistants match name '${target}'. Use a dir instead.`,
    )
  }
  // Directories compare with their symlinks resolved
  const dir = await canonicalizePath(resolve(target))
  const byDir: AssistantConfigEntry[] = []
  for (const assistant of assistants) {
    if ((await canonicalizePath(assistant.dir)) === dir) byDir.push(assistant)
  }
  if (byDir.length >= 1) return byDir[0]!.dir
  fail(`no assistant matched '${target}'`)
}

async function handleRemoteControl(
  args: KindArgs,
  jsonPath: string,
): Promise<void> {
  if (args.action === 'list') {
    const config = await loadConfigOrFail(jsonPath)
    const servers = config.remoteControl ?? []
    if (args.json) {
      printLine(jsonStringify(servers, null, 2))
      return
    }
    printEntries(
      servers.map(server => ({
        kind: 'remote-control',
        dir: server.dir,
        name: server.name ?? basename(server.dir),
        spawnMode: server.spawnMode ?? 'same-dir',
      })),
    )
    return
  }

  if (args.action === 'remove') {
    if (!args.removeTarget) {
      fail('usage: claude daemon remote-control remove <name-or-dir>')
    }
    await requireService()
    const dir = await findRemoteControlDir(args.removeTarget, jsonPath)
    await removeRemoteControlEntry(dir, jsonPath)
    printLine(`removed ${dir}`)
    return
  }

  await requireService()
  const dir = await canonicalizePath(
    resolve(args.flags.get('dir') ?? getCwd()),
  )
  const { isPathTrusted } = await import('../utils/config.js')
  if (!isPathTrusted(dir)) {
    fail(
      `${dir} is not a trusted directory — run \`claude\` there once and accept the trust dialog.`,
    )
  }
  const name = args.flags.get('name')
  const spawnMode = args.flags.get('spawn-mode')
  if (
    spawnMode !== undefined &&
    spawnMode !== 'same-dir' &&
    spawnMode !== 'worktree'
  ) {
    fail(`--spawn-mode must be same-dir or worktree, got '${spawnMode}'`)
  }
  const result = await upsertRemoteControlEntry(
    { dir, name, spawnMode: spawnMode as 'same-dir' | 'worktree' | undefined },
    jsonPath,
  )
  printLine(`${result} remote-control server for ${dir}`)
}

async function findRemoteControlDir(
  target: string,
  jsonPath: string,
): Promise<string> {
  const config = await loadConfigOrFail(jsonPath)
  const servers = config.remoteControl ?? []
  const byName = servers.filter(s => (s.name ?? basename(s.dir)) === target)
  if (byName.length === 1) return byName[0]!.dir
  if (byName.length > 1) {
    fail(
      `ambiguous: multiple remote-control servers match name '${target}'. Use a dir instead.`,
    )
  }
  const dir = await canonicalizePath(resolve(target))
  const byDir: typeof servers = []
  for (const server of servers) {
    if ((await canonicalizePath(server.dir)) === dir) byDir.push(server)
  }
  if (byDir.length >= 1) return byDir[0]!.dir
  fail(`no remote-control server matched '${target}'`)
}

export async function handleListAllKinds(
  json: boolean,
  jsonPath: string = getDaemonConfigPath(),
): Promise<void> {
  const entries = await collectEntries(jsonPath)
  if (json) {
    printLine(jsonStringify(entries, null, 2))
    return
  }
  printEntries(entries)
}

export async function handleCliKind(
  kind: 'scheduled' | 'assistant' | 'remote-control',
  argv: string[],
  jsonPath: string = getDaemonConfigPath(),
): Promise<void> {
  const args = parseKindArgs(kind, argv)
  if (kind === 'scheduled') return handleScheduled(args, jsonPath)
  if (kind === 'assistant') return handleAssistant(args, jsonPath)
  return handleRemoteControl(args, jsonPath)
}
