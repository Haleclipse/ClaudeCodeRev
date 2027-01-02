import * as fs from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import { DUMP_PROMPTS_MAX_AGE_DAYS } from '../constants/dumpPrompts.js'
import { sweepExpiredDrafts } from '../jobs/fleetViewDraft.js'
import { isSettledJob, readJobState } from '../jobs/state.js'
import { logEvent } from '../services/analytics/index.js'
import { CACHE_PATHS } from './cachePaths.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { isENOENT } from './errors.js'
import { type FsOperations, getFsImplementation } from './fsOperations.js'
import {
  isProcessRunning,
  isSameProcessAsync,
} from './genericProcessUtils.js'
import { cleanupOldImageCaches } from './imageStore.js'
import * as lockfile from './lockfile.js'
import { logError } from './log.js'
import { cleanupOldVersions } from './nativeInstaller/index.js'
import { cleanupOldPastes } from './pasteStore.js'
import { getProjectsDir } from './sessionPaths.js'
import { getSettingsWithAllErrors } from './settings/allErrors.js'
import { isSettingSourceEnabled } from './settings/constants.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
  rawSettingsContainsKey,
} from './settings/settings.js'
import { jsonParse } from './slowOperations.js'
import { textBefore } from './stringUtils.js'
import { getUserTempDir } from './tempfile.js'
import { TOOL_RESULTS_SUBDIR } from './toolResultStorage.js'
import { cleanupStaleAgentWorktrees } from './worktree.js'

const DEFAULT_CLEANUP_PERIOD_DAYS = 30

function isRetentionCleanupAllowed(): boolean {
  // userSettings disabled via --setting-sources and no enabled source sets
  // cleanupPeriodDays: skip the retention-based cleanup below.
  if (
    !isSettingSourceEnabled('userSettings') &&
    getSettings_DEPRECATED()?.cleanupPeriodDays === undefined
  ) {
    logForDebugging(
      'Skipping retention cleanup: userSettings source is disabled (--setting-sources) and no enabled source provides cleanupPeriodDays.',
    )
    return false
  }

  // A managed cleanupPeriodDays applies regardless of errors in other settings
  if (
    getSettingsForSource('policySettings')?.cleanupPeriodDays !== undefined
  ) {
    return true
  }

  // If settings have validation errors but the user explicitly set cleanupPeriodDays,
  // skip cleanup entirely rather than falling back to the default (30 days).
  // This prevents accidentally deleting files when the user intended a different retention period.
  const { errors } = getSettingsWithAllErrors()
  if (errors.length > 0 && rawSettingsContainsKey('cleanupPeriodDays')) {
    logForDebugging(
      'Skipping cleanup: settings have validation errors but cleanupPeriodDays was explicitly set. Fix settings errors to enable cleanup.',
    )
    return false
  }

  return true
}

// Returns null (skip cleanup) for cleanupPeriodDays 0. The schema now requires
// >= 1; this is the defensive side — 0 used to compute a cutoff of "now",
// i.e. treat every transcript as expired.
// maxDays caps the retention period.
function getCutoffDate(maxDays?: number): Date | null {
  const settings = getSettings_DEPRECATED() || {}
  let cleanupPeriodDays =
    settings.cleanupPeriodDays ?? DEFAULT_CLEANUP_PERIOD_DAYS
  if (cleanupPeriodDays === 0) {
    return null
  }
  if (maxDays !== undefined && maxDays < cleanupPeriodDays) {
    cleanupPeriodDays = maxDays
  }
  const cleanupPeriodMs = cleanupPeriodDays * 24 * 60 * 60 * 1000
  return new Date(Date.now() - cleanupPeriodMs)
}

export type CleanupResult = {
  messages: number
  errors: number
}

export function addCleanupResults(
  a: CleanupResult,
  b: CleanupResult,
): CleanupResult {
  return {
    messages: a.messages + b.messages,
    errors: a.errors + b.errors,
  }
}

export function convertFileNameToDate(filename: string): Date {
  const isoStr = textBefore(filename, '.').replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/, 'T$1:$2:$3.$4Z')
  return new Date(isoStr)
}

async function cleanupOldFilesInDirectory(
  dirPath: string,
  cutoffDate: Date,
  isMessagePath: boolean,
): Promise<CleanupResult> {
  const result: CleanupResult = { messages: 0, errors: 0 }

  try {
    const files = await getFsImplementation().readdir(dirPath)

    for (const file of files) {
      try {
        // Convert filename format where all ':.' were replaced with '-'
        const timestamp = convertFileNameToDate(file.name)
        if (timestamp < cutoffDate) {
          await getFsImplementation().unlink(join(dirPath, file.name))
          // Increment the appropriate counter
          if (isMessagePath) {
            result.messages++
          } else {
            result.errors++
          }
        }
      } catch (error) {
        // Log but continue processing other files
        logForDebugging(
          `Failed to clean up file ${file.name} in ${dirPath}: ${error}`,
          { level: 'error' },
        )
      }
    }
  } catch (error: unknown) {
    // Ignore if directory doesn't exist
    if (error instanceof Error && !isENOENT(error)) {
      logError(error)
    }
  }

  return result
}

export async function cleanupOldMessageFiles(): Promise<CleanupResult> {
  const fsImpl = getFsImplementation()
  const cutoffDate = getCutoffDate()
  if (cutoffDate === null) {
    return { messages: 0, errors: 0 }
  }
  const errorPath = CACHE_PATHS.errors()
  const baseCachePath = CACHE_PATHS.baseLogs()

  // Clean up message and error logs
  let result = await cleanupOldFilesInDirectory(errorPath, cutoffDate, false)

  // Clean up MCP logs
  try {
    let dirents
    try {
      dirents = await fsImpl.readdir(baseCachePath)
    } catch {
      return result
    }

    const mcpLogDirs = dirents
      .filter(
        dirent => dirent.isDirectory() && dirent.name.startsWith('mcp-logs-'),
      )
      .map(dirent => join(baseCachePath, dirent.name))

    for (const mcpLogDir of mcpLogDirs) {
      // Clean up files in MCP log directory
      result = addCleanupResults(
        result,
        await cleanupOldFilesInDirectory(mcpLogDir, cutoffDate, true),
      )
      await tryRmdir(mcpLogDir, fsImpl)
    }
  } catch (error: unknown) {
    if (error instanceof Error && !isENOENT(error)) {
      logError(error)
    }
  }

  return result
}

async function unlinkIfOld(
  filePath: string,
  cutoffDate: Date,
  fsImpl: FsOperations,
): Promise<boolean> {
  const stats = await fsImpl.stat(filePath)
  if (stats.mtime < cutoffDate) {
    await fsImpl.unlink(filePath)
    return true
  }
  return false
}

async function tryRmdir(dirPath: string, fsImpl: FsOperations): Promise<void> {
  try {
    await fsImpl.rmdir(dirPath)
  } catch {
    // not empty / doesn't exist
  }
}

export async function cleanupOldSessionFiles(): Promise<CleanupResult> {
  const cutoffDate = getCutoffDate()
  const result: CleanupResult = { messages: 0, errors: 0 }
  if (cutoffDate === null) {
    return result
  }
  const projectsDir = getProjectsDir()
  const fsImpl = getFsImplementation()

  let projectDirents
  try {
    projectDirents = await fsImpl.readdir(projectsDir)
  } catch {
    return result
  }

  for (const projectDirent of projectDirents) {
    if (!projectDirent.isDirectory()) continue
    const projectDir = join(projectsDir, projectDirent.name)

    // Single readdir per project directory — partition into files and session dirs
    let entries
    try {
      entries = await fsImpl.readdir(projectDir)
    } catch {
      result.errors++
      continue
    }

    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()))

    for (const entry of entries) {
      if (entry.isFile()) {
        if (!entry.name.endsWith('.jsonl') && !entry.name.endsWith('.cast')) {
          continue
        }
        try {
          if (
            await unlinkIfOld(join(projectDir, entry.name), cutoffDate, fsImpl)
          ) {
            result.messages++
            if (entry.name.endsWith('.jsonl')) {
              const sessionId = entry.name.slice(0, -'.jsonl'.length)
              if (sessionId && sessionId !== '.' && sessionId !== '..') {
                await fsImpl
                  .rm(join(projectDir, sessionId), {
                    recursive: true,
                    force: true,
                  })
                  .catch(() => {
                    result.errors++
                  })
              }
            }
          }
        } catch {
          result.errors++
        }
      } else if (entry.isDirectory()) {
        // Session directory — clean up tool-results/<toolDir>/* and
        // frame/*.html beneath it
        const sessionDir = join(projectDir, entry.name)
        const toolResultsDir = join(sessionDir, TOOL_RESULTS_SUBDIR)
        // No tool-results dir — treat as empty
        const toolDirs = await fsImpl.readdir(toolResultsDir).catch(() => [])
        for (const toolEntry of toolDirs) {
          if (toolEntry.isFile()) {
            try {
              if (
                await unlinkIfOld(
                  join(toolResultsDir, toolEntry.name),
                  cutoffDate,
                  fsImpl,
                )
              ) {
                result.messages++
              }
            } catch {
              result.errors++
            }
          } else if (toolEntry.isDirectory()) {
            const toolDirPath = join(toolResultsDir, toolEntry.name)
            let toolFiles
            try {
              toolFiles = await fsImpl.readdir(toolDirPath)
            } catch {
              continue
            }
            for (const tf of toolFiles) {
              if (!tf.isFile()) continue
              try {
                if (
                  await unlinkIfOld(
                    join(toolDirPath, tf.name),
                    cutoffDate,
                    fsImpl,
                  )
                ) {
                  result.messages++
                }
              } catch {
                result.errors++
              }
            }
            await tryRmdir(toolDirPath, fsImpl)
          }
        }
        await tryRmdir(toolResultsDir, fsImpl)

        const frameDir = join(sessionDir, 'frame')
        for (const frameEntry of await fsImpl
          .readdir(frameDir)
          .catch(() => [])) {
          if (!frameEntry.isFile() || !frameEntry.name.endsWith('.html')) {
            continue
          }
          try {
            if (
              await unlinkIfOld(
                join(frameDir, frameEntry.name),
                cutoffDate,
                fsImpl,
              )
            ) {
              result.messages++
            }
          } catch {
            result.errors++
          }
        }
        await tryRmdir(frameDir, fsImpl)

        // MCP task metadata
        const mcpTasksDir = join(sessionDir, 'mcp-tasks')
        for (const taskEntry of await fsImpl
          .readdir(mcpTasksDir)
          .catch(() => [])) {
          if (!taskEntry.isFile() || !taskEntry.name.endsWith('.json')) {
            continue
          }
          try {
            if (
              await unlinkIfOld(
                join(mcpTasksDir, taskEntry.name),
                cutoffDate,
                fsImpl,
              )
            ) {
              result.messages++
            }
          } catch {
            result.errors++
          }
        }
        await tryRmdir(mcpTasksDir, fsImpl)
        await tryRmdir(sessionDir, fsImpl)
      }
    }

    await tryRmdir(projectDir, fsImpl)
  }

  return result
}

/**
 * Generic helper for cleaning up old files in a single directory
 * @param dirPath Path to the directory to clean
 * @param extension File extension to filter (e.g., '.md', '.jsonl'); '' matches
 *   every file
 * @param removeEmptyDir Whether to remove the directory if empty after cleanup
 * @param maxAgeDays Longest retention of these files, in days
 */
async function cleanupSingleDirectory(
  dirPath: string,
  extension: string,
  removeEmptyDir: boolean = true,
  maxAgeDays?: number,
): Promise<CleanupResult> {
  const cutoffDate = getCutoffDate(maxAgeDays)
  const result: CleanupResult = { messages: 0, errors: 0 }
  if (cutoffDate === null) {
    return result
  }
  const fsImpl = getFsImplementation()

  let dirents
  try {
    dirents = await fsImpl.readdir(dirPath)
  } catch {
    return result
  }

  for (const dirent of dirents) {
    if (!dirent.isFile() || !dirent.name.endsWith(extension)) continue
    try {
      if (await unlinkIfOld(join(dirPath, dirent.name), cutoffDate, fsImpl)) {
        result.messages++
      }
    } catch {
      result.errors++
    }
  }

  if (removeEmptyDir) {
    await tryRmdir(dirPath, fsImpl)
  }

  return result
}

/**
 * Remove <config home>/hfi-auth.json when it is older than the cleanup
 * cutoff.
 */
async function cleanupOldHfiAuthFile(): Promise<CleanupResult> {
  const result: CleanupResult = { messages: 0, errors: 0 }
  const cutoffDate = getCutoffDate()
  if (cutoffDate === null) return result
  const filePath = join(getClaudeConfigHomeDir(), 'hfi-auth.json')
  try {
    if (await unlinkIfOld(filePath, cutoffDate, getFsImplementation())) {
      result.messages++
    }
  } catch (error) {
    if (!isENOENT(error)) {
      logForDebugging(`Failed to clean up HFI auth file: ${error}`, {
        level: 'error',
      })
      result.errors++
    }
  }
  return result
}

// <config home>/mcp-needs-auth-cache.json, removed once it is past the cutoff
async function cleanupOldMcpNeedsAuthCache(): Promise<CleanupResult> {
  const result: CleanupResult = { messages: 0, errors: 0 }
  const cutoffDate = getCutoffDate()
  if (cutoffDate === null) return result
  const filePath = join(getClaudeConfigHomeDir(), 'mcp-needs-auth-cache.json')
  try {
    if (await unlinkIfOld(filePath, cutoffDate, getFsImplementation())) {
      result.messages++
    }
  } catch (error) {
    if (!isENOENT(error)) {
      logError(error)
      result.errors++
    }
  }
  return result
}

export function cleanupOldPlanFiles(): Promise<CleanupResult> {
  const plansDir = join(getClaudeConfigHomeDir(), 'plans')
  return cleanupSingleDirectory(plansDir, '.md')
}

/**
 * Remove the directories under <config home>/<subdirectory> not modified since
 * the cleanup cutoff, then the subdirectory itself if that leaves it empty.
 * Names in `keep` stay, and so do directories `shouldSkip` answers true for.
 */
async function cleanupOldSubdirectories(
  subdirectory: string,
  keep?: Set<string>,
  shouldSkip?: (dirPath: string) => Promise<boolean>,
): Promise<CleanupResult> {
  const cutoffDate = getCutoffDate()
  const result: CleanupResult = { messages: 0, errors: 0 }
  if (cutoffDate === null) {
    return result
  }
  const fsImpl = getFsImplementation()
  const baseDir = join(getClaudeConfigHomeDir(), subdirectory)

  let dirents
  try {
    dirents = await fsImpl.readdir(baseDir)
  } catch {
    return result
  }

  for (const dirent of dirents) {
    if (!dirent.isDirectory() || keep?.has(dirent.name)) continue
    const dirPath = join(baseDir, dirent.name)
    try {
      const stats = await fsImpl.stat(dirPath)
      if (stats.mtime < cutoffDate) {
        if (await shouldSkip?.(dirPath)) continue
        await fsImpl.rm(dirPath, { recursive: true, force: true })
        result.messages++
      }
    } catch {
      result.errors++
    }
  }

  await tryRmdir(baseDir, fsImpl)
  return result
}

export function cleanupOldFileHistoryBackups(): Promise<CleanupResult> {
  return cleanupOldSubdirectories('file-history')
}

export function cleanupOldSessionEnvDirs(): Promise<CleanupResult> {
  return cleanupOldSubdirectories('session-env')
}

function cleanupOldTaskDirs(): Promise<CleanupResult> {
  return cleanupOldSubdirectories('tasks')
}

// The /insights data under <config home>/usage-data
async function cleanupOldUsageData(): Promise<CleanupResult> {
  const usageDir = join(getClaudeConfigHomeDir(), 'usage-data')
  let result = await cleanupSingleDirectory(join(usageDir, 'facets'), '.json')
  result = addCleanupResults(
    result,
    await cleanupSingleDirectory(join(usageDir, 'session-meta'), '.json'),
  )
  result = addCleanupResults(
    result,
    await cleanupSingleDirectory(usageDir, '.html', false),
  )
  await tryRmdir(usageDir, getFsImplementation())
  return result
}

// Transcript copies written to the temp directory to open in an editor
async function cleanupOldTranscriptTempFiles(): Promise<CleanupResult> {
  const cutoffDate = getCutoffDate()
  const result: CleanupResult = { messages: 0, errors: 0 }
  if (cutoffDate === null) return result
  const fsImpl = getFsImplementation()
  let tempDir: string
  try {
    tempDir = getUserTempDir()
  } catch {
    return result
  }
  let dirents
  try {
    dirents = await fsImpl.readdir(tempDir)
  } catch {
    return result
  }
  for (const dirent of dirents) {
    if (
      !dirent.isFile() ||
      !dirent.name.startsWith('cc-transcript-') ||
      !dirent.name.endsWith('.txt')
    ) {
      continue
    }
    try {
      if (
        await unlinkIfOld(join(tempDir, dirent.name), cutoffDate, fsImpl)
      ) {
        result.messages++
      }
    } catch {
      result.errors++
    }
  }
  return result
}

function cleanupOldDumpPrompts(): Promise<CleanupResult> {
  return cleanupSingleDirectory(
    join(getClaudeConfigHomeDir(), 'dump-prompts'),
    '.jsonl',
    true,
    DUMP_PROMPTS_MAX_AGE_DAYS,
  )
}

function cleanupOldShellSnapshots(): Promise<CleanupResult> {
  return cleanupSingleDirectory(
    join(getClaudeConfigHomeDir(), 'shell-snapshots'),
    '.sh',
  )
}

// Reports, facets and session metadata under <config home>/usage-data past the
// cutoff; emptied facets/ and session-meta/ directories are removed, the
// usage-data directory itself is left in place
async function cleanupInsightsCacheFiles(): Promise<CleanupResult> {
  const usageDir = join(getClaudeConfigHomeDir(), 'usage-data')
  const [reports, facets, sessionMeta] = await Promise.all([
    cleanupSingleDirectory(usageDir, '.html', false),
    cleanupSingleDirectory(join(usageDir, 'facets'), '.json'),
    cleanupSingleDirectory(join(usageDir, 'session-meta'), '.json'),
  ])
  return addCleanupResults(addCleanupResults(reports, facets), sessionMeta)
}

// State of background jobs and of the daemon past the cutoff: records of
// settled sessions, dispatch files, job directories, logs, the roster and the
// drafts of the agents view
async function cleanupOldDaemonJobFiles(): Promise<CleanupResult> {
  const claudeDir = getClaudeConfigHomeDir()
  let result = await cleanupSingleDirectory(
    join(claudeDir, 'jobs', 'settled'),
    '.json',
  )
  result = addCleanupResults(
    result,
    await cleanupSingleDirectory(
      join(claudeDir, 'daemon', 'dispatch', 'rejected'),
      '.json',
    ),
  )
  result = addCleanupResults(
    result,
    await cleanupSingleDirectory(
      join(claudeDir, 'daemon', 'dispatch'),
      '.json',
      false,
    ),
  )

  // A managed retention period applies to pinned and unfinished jobs too
  const managedPeriod =
      getSettingsForSource('policySettings')?.cleanupPeriodDays !== undefined,
    keptJobs = new Set<string>()
  if (!managedPeriod) {
    try {
      const raw = await getFsImplementation().readFile(
          join(claudeDir, 'jobs', 'pins.json'),
          { encoding: 'utf-8' },
        ),
        pinned = jsonParse(raw)
      if (Array.isArray(pinned)) {
        for (const id of pinned) if (typeof id === 'string') keptJobs.add(id)
      }
    } catch {}
  }

  // The jobs of workers that are still running are kept
  let rosterRead = false,
    workerAlive = false
  try {
    const raw = await getFsImplementation().readFile(
        join(claudeDir, 'daemon', 'roster.json'),
        { encoding: 'utf-8' },
      ),
      roster = jsonParse(raw)
    if (roster !== null && typeof roster === 'object' && 'workers' in roster) {
      const workers = roster.workers
      if (workers !== null && typeof workers === 'object') {
        rosterRead = true
        for (const [id, worker] of Object.entries(workers)) {
          if (
            worker !== null &&
            typeof worker === 'object' &&
            'pid' in worker &&
            typeof worker.pid === 'number' &&
            isProcessRunning(worker.pid) &&
            (await isSameProcessAsync(
              worker.pid,
              'procStart' in worker && typeof worker.procStart === 'string'
                ? worker.procStart
                : undefined,
            ))
          ) {
            keptJobs.add(id)
            workerAlive = true
          }
        }
      }
    }
  } catch {}

  result = addCleanupResults(
    result,
    await cleanupOldSubdirectories(
      'jobs',
      keptJobs,
      managedPeriod
        ? undefined
        : async jobDir => {
            const state = await readJobState(jobDir)
            if (state === null) return true
            return !isSettledJob(state)
          },
    ),
  )

  const cutoffDate = getCutoffDate()
  if (cutoffDate !== null) {
    const fsImpl = getFsImplementation()
    for (const path of [
      join(claudeDir, 'daemon.log'),
      join(claudeDir, 'daemon.log.1'),
    ]) {
      try {
        if (await unlinkIfOld(path, cutoffDate, fsImpl)) result.messages++
      } catch (error) {
        if (!isENOENT(error)) result.errors++
      }
    }
    const rosterPath = join(claudeDir, 'daemon', 'roster.json')
    try {
      if (
        (await fsImpl.stat(rosterPath)).mtime < cutoffDate &&
        !workerAlive &&
        (rosterRead || managedPeriod)
      ) {
        await fsImpl.unlink(rosterPath)
        result.messages++
      }
    } catch (error) {
      if (!isENOENT(error)) result.errors++
    }
    for (const entry of await fsImpl
      .readdir(join(claudeDir, 'daemon'))
      .catch(() => [])) {
      if (!entry.isFile() || !entry.name.startsWith('roster.json.corrupt.')) {
        continue
      }
      try {
        if (
          await unlinkIfOld(
            join(claudeDir, 'daemon', entry.name),
            cutoffDate,
            fsImpl,
          )
        ) {
          result.messages++
        }
      } catch {
        result.errors++
      }
    }
  }

  await sweepExpiredDrafts()
  return result
}

// Every file in the config backups directory; the directory itself is kept
function cleanupOldBackups(): Promise<CleanupResult> {
  return cleanupSingleDirectory(
    join(getClaudeConfigHomeDir(), 'backups'),
    '',
    false,
  )
}

/**
 * Cleans up old debug log files from ~/.claude/debug/
 * Preserves the 'latest' symlink which points to the current session's log.
 * Debug logs can grow very large (especially with the infinite logging loop bug)
 * and accumulate indefinitely without this cleanup.
 */
export async function cleanupOldDebugLogs(): Promise<CleanupResult> {
  const cutoffDate = getCutoffDate()
  const result: CleanupResult = { messages: 0, errors: 0 }
  if (cutoffDate === null) {
    return result
  }
  const fsImpl = getFsImplementation()
  const debugDir = join(getClaudeConfigHomeDir(), 'debug')

  let dirents
  try {
    dirents = await fsImpl.readdir(debugDir)
  } catch {
    return result
  }

  for (const dirent of dirents) {
    // Preserve the 'latest' symlink
    if (
      !dirent.isFile() ||
      !dirent.name.endsWith('.txt') ||
      dirent.name === 'latest'
    ) {
      continue
    }
    try {
      if (await unlinkIfOld(join(debugDir, dirent.name), cutoffDate, fsImpl)) {
        result.messages++
      }
    } catch {
      result.errors++
    }
  }

  // Intentionally do NOT remove debugDir even if empty — needed for future logs
  return result
}

// Bundles /feedback wrote for sessions that have no upload channel
async function cleanupOldFeedbackBundles(): Promise<CleanupResult> {
  return cleanupSingleDirectory(
    join(getClaudeConfigHomeDir(), 'feedback-bundles'),
    '.zip',
  )
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000

/**
 * Clean up old npm cache entries for Anthropic packages.
 * This helps reduce disk usage since we publish many dev versions per day.
 * Only runs once per day for Ant users.
 */
export async function cleanupNpmCacheForAnthropicPackages(): Promise<void> {
  const markerPath = join(getClaudeConfigHomeDir(), '.npm-cache-cleanup')

  try {
    const stat = await fs.stat(markerPath)
    if (Date.now() - stat.mtimeMs < ONE_DAY_MS) {
      logForDebugging('npm cache cleanup: skipping, ran recently')
      return
    }
  } catch {
    // File doesn't exist, proceed with cleanup
  }

  try {
    await lockfile.lock(markerPath, { retries: 0, realpath: false })
  } catch {
    logForDebugging('npm cache cleanup: skipping, lock held')
    return
  }

  logForDebugging('npm cache cleanup: starting')

  const npmCachePath = join(homedir(), '.npm', '_cacache')

  const NPM_CACHE_RETENTION_COUNT = 5

  const startTime = Date.now()
  try {
    const cacache = await import('cacache')
    const cutoff = startTime - ONE_DAY_MS

    // Stream index entries and collect all Anthropic package entries.
    // Previous implementation used cacache.verify() which does a full
    // integrity check + GC of the ENTIRE cache — O(all content blobs).
    // On large caches this took 60+ seconds and blocked the event loop.
    const stream = cacache.ls.stream(npmCachePath)
    const anthropicEntries: { key: string; time: number }[] = []
    for await (const entry of stream as AsyncIterable<{
      key: string
      time: number
    }>) {
      if (entry.key.includes('@anthropic-ai/claude-')) {
        anthropicEntries.push({ key: entry.key, time: entry.time })
      }
    }

    // Group by package name (everything before the last @version separator)
    const byPackage = new Map<string, { key: string; time: number }[]>()
    for (const entry of anthropicEntries) {
      const atVersionIdx = entry.key.lastIndexOf('@')
      const pkgName =
        atVersionIdx > 0 ? entry.key.slice(0, atVersionIdx) : entry.key
      const existing = byPackage.get(pkgName) ?? []
      existing.push(entry)
      byPackage.set(pkgName, existing)
    }

    // Remove entries older than 1 day OR beyond the top N most recent per package
    const keysToRemove: string[] = []
    for (const [, entries] of byPackage) {
      entries.sort((a, b) => b.time - a.time) // newest first
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!
        if (entry.time < cutoff || i >= NPM_CACHE_RETENTION_COUNT) {
          keysToRemove.push(entry.key)
        }
      }
    }

    await Promise.all(
      keysToRemove.map(key => cacache.rm.entry(npmCachePath, key)),
    )

    await fs.writeFile(markerPath, new Date().toISOString())

    const durationMs = Date.now() - startTime
    if (keysToRemove.length > 0) {
      logForDebugging(
        `npm cache cleanup: Removed ${keysToRemove.length} old @anthropic-ai entries in ${durationMs}ms`,
      )
    } else {
      logForDebugging(`npm cache cleanup: completed in ${durationMs}ms`)
    }
    logEvent('tengu_npm_cache_cleanup', {
      success: true,
      durationMs,
      entriesRemoved: keysToRemove.length,
    })
  } catch (error) {
    logError(error as Error)
    logEvent('tengu_npm_cache_cleanup', {
      success: false,
      durationMs: Date.now() - startTime,
    })
  } finally {
    await lockfile.unlock(markerPath, { realpath: false }).catch(() => {})
  }
}

/**
 * Throttled wrapper around cleanupOldVersions for recurring cleanup in long-running sessions.
 * Uses a marker file and lock to ensure it runs at most once per 24 hours,
 * and does not block if another process is already running cleanup.
 * The regular cleanupOldVersions() should still be used for installer flows.
 */
export async function cleanupOldVersionsThrottled(): Promise<void> {
  const markerPath = join(getClaudeConfigHomeDir(), '.version-cleanup')

  try {
    const stat = await fs.stat(markerPath)
    if (Date.now() - stat.mtimeMs < ONE_DAY_MS) {
      logForDebugging('version cleanup: skipping, ran recently')
      return
    }
  } catch {
    // File doesn't exist, proceed with cleanup
  }

  try {
    await lockfile.lock(markerPath, { retries: 0, realpath: false })
  } catch {
    logForDebugging('version cleanup: skipping, lock held')
    return
  }

  logForDebugging('version cleanup: starting (throttled)')

  try {
    await cleanupOldVersions()
    await fs.writeFile(markerPath, new Date().toISOString())
  } catch (error) {
    logError(error as Error)
  } finally {
    await lockfile.unlock(markerPath, { realpath: false }).catch(() => {})
  }
}

export async function cleanupOldMessageFilesInBackground(): Promise<void> {
  await cleanupOldImageCaches()

  if (!isRetentionCleanupAllowed()) return

  await cleanupOldMessageFiles()
  await cleanupOldSessionFiles()
  await cleanupOldPlanFiles()
  await cleanupOldFileHistoryBackups()
  await cleanupOldSessionEnvDirs()
  await cleanupOldTaskDirs()
  await cleanupOldUsageData()
  await cleanupOldTranscriptTempFiles()
  await cleanupOldDebugLogs()
  await cleanupOldFeedbackBundles()
  await cleanupOldDumpPrompts()
  await cleanupOldShellSnapshots()
  await cleanupInsightsCacheFiles()
  await cleanupOldDaemonJobFiles()
  await cleanupOldBackups()
  await cleanupOldHfiAuthFile()
  await cleanupOldMcpNeedsAuthCache()
  const cutoffDate = getCutoffDate()
  if (cutoffDate !== null) {
    await cleanupOldPastes(cutoffDate)
    const removedWorktrees = await cleanupStaleAgentWorktrees(cutoffDate)
    if (removedWorktrees > 0) {
      logEvent('tengu_worktree_cleanup', { removed: removedWorktrees })
    }
  }
  if (process.env.USER_TYPE === 'ant') {
    await cleanupNpmCacheForAnthropicPackages()
  }
}
