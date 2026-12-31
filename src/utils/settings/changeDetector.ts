import chokidar, { type FSWatcher } from 'chokidar'
import { realpath, stat } from 'fs/promises'
import * as platformPath from 'path'
import { getIsRemoteMode } from '../../bootstrap/state.js'
import { registerCleanup } from '../cleanupRegistry.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import {
  type ConfigChangeSource,
  executeConfigChangeHooks,
  hasBlockingResult,
} from '../hooks.js'
import { logError } from '../log.js'
import { getPlatform } from '../platform.js'
import { createSignal } from '../signal.js'
import { jsonStringify } from '../slowOperations.js'
import { SETTING_SOURCES, type SettingSource } from './constants.js'
import { clearInternalWrites, consumeInternalWrite } from './internalWrites.js'
import { getManagedSettingsDropInDir } from './managedPath.js'
import {
  getHkcuSettings,
  getMdmSettings,
  getWindowsManagedSettingsFingerprint,
  getWslInheritsWindowsSettings,
  refreshMdmSettings,
  setMdmSettingsCache,
} from './mdm/settings.js'
import { getSettingsFilePathForSource } from './settings.js'
import { resetSettingsCache } from './settingsCache.js'
import { settingsChanged } from './settingsChanged.js'

/**
 * Time in milliseconds to wait for file writes to stabilize before processing.
 * This helps avoid processing partial writes or rapid successive changes.
 */
const FILE_STABILITY_THRESHOLD_MS = 1000

/**
 * Polling interval in milliseconds for checking file stability.
 * Used by chokidar's awaitWriteFinish option.
 * Must be lower than FILE_STABILITY_THRESHOLD_MS.
 */
const FILE_STABILITY_POLL_INTERVAL_MS = 500

/**
 * Time window in milliseconds to consider a file change as internal.
 * If a file change occurs within this window after markInternalWrite() is called,
 * it's assumed to be from Claude Code itself and won't trigger a watcher notification.
 */
const INTERNAL_WRITE_WINDOW_MS = 5000

/**
 * Poll interval for MDM settings (registry/plist) changes.
 * These can't be watched via filesystem events, so we poll periodically.
 */
const MDM_POLL_INTERVAL_MS = 30 * 60 * 1000 // 30 minutes

/**
 * Grace period in milliseconds before processing a settings file deletion.
 * Handles the common delete-and-recreate pattern during auto-updates or when
 * another session starts up. If an `add` or `change` event fires within this
 * window (file was recreated), the deletion is cancelled and treated as a change.
 *
 * Must exceed chokidar's awaitWriteFinish delay (stabilityThreshold + pollInterval)
 * so the grace window outlasts the write stability check on the recreated file.
 */
const DELETION_GRACE_MS =
  FILE_STABILITY_THRESHOLD_MS + FILE_STABILITY_POLL_INTERVAL_MS + 200

export type SettingsChangeDetectorOptions = {
  stabilityThreshold?: number
  pollInterval?: number
  mdmPollInterval?: number
  deletionGrace?: number
}

/**
 * Create a settings change detector. Options override the timing constants
 * (for faster test execution). The detector re-emits the global settings
 * change signal (see settingsChanged.ts) to its own subscribers, so
 * programmatic writes through updateSettingsForSource reach them too.
 */
export function createSettingsChangeDetector(
  options?: SettingsChangeDetectorOptions,
) {
  const stabilityThreshold =
    options?.stabilityThreshold ?? FILE_STABILITY_THRESHOLD_MS
  const pollInterval = options?.pollInterval ?? FILE_STABILITY_POLL_INTERVAL_MS
  const mdmPollInterval = options?.mdmPollInterval ?? MDM_POLL_INTERVAL_MS
  const deletionGrace = options?.deletionGrace ?? DELETION_GRACE_MS
  const changed = createSignal<[source: SettingSource]>()
  const unsubscribeGlobal = settingsChanged.subscribe(source =>
    changed.emit(source),
  )
  let watcher: FSWatcher | null = null
  let mdmPollTimer: ReturnType<typeof setInterval> | null = null
  let lastMdmSnapshot: string | null = null
  let initialized = false
  let disposed = false
  const pendingDeletions = new Map<string, ReturnType<typeof setTimeout>>()
  let unregisterCleanup: (() => void) | null = null
  // Symlink targets of settings files, mapped to the settings file paths
  let realpathToCanonical = new Map<string, string>()

  /**
   * Initialize file watching
   */
  async function initialize(): Promise<void> {
    if (getIsRemoteMode()) return
    if (initialized || disposed) return
    initialized = true

    // Start MDM poll for registry/plist changes (independent of filesystem watching)
    startMdmPoll()

    // Register cleanup to properly dispose during graceful shutdown
    unregisterCleanup = registerCleanup(dispose)

    const targets = await getWatchTargets()
    const { dirs, settingsFiles, dropInDir } = targets
    realpathToCanonical = targets.realpathToCanonical
    if (disposed) return // dispose() ran during the await
    if (dirs.length === 0) return

    logForDebugging(
      `Watching for changes in setting files ${[...settingsFiles].join(', ')}...${dropInDir ? ` and drop-in directory ${dropInDir}` : ''}`,
    )
    for (const [target, canonical] of realpathToCanonical) {
      logForDebugging(
        `Settings file ${canonical} is a symlink to ${target}; also watching ${platformPath.dirname(target)} so atomic-save edits to the target are detected`,
      )
    }

    watcher = chokidar.watch(dirs, {
      persistent: true,
      ignoreInitial: true,
      depth: 0, // Only watch immediate children, not subdirectories
      awaitWriteFinish: {
        stabilityThreshold,
        pollInterval,
      },
      ignored: (path, stats) => {
        // Ignore special file types (sockets, FIFOs, devices) - they cannot be watched
        // and will error with EOPNOTSUPP on macOS.
        if (stats && !stats.isFile() && !stats.isDirectory()) return true
        // Ignore .git directories
        if (path.split(/[/\\]/).some(dir => dir === '.git')) return true
        // Allow directories (chokidar needs them for directory-level watching)
        // and paths without stats (chokidar's initial check before stat)
        if (!stats || stats.isDirectory()) return false
        // Only watch known settings files, ignore everything else in the directory
        // Note: chokidar normalizes paths to forward slashes on Windows, so we
        // normalize back to native format for comparison
        const normalized = platformPath.normalize(path)
        if (settingsFiles.has(normalized)) return false
        // Also accept .json files inside the managed-settings.d/ drop-in directory
        if (
          dropInDir &&
          normalized.startsWith(dropInDir + platformPath.sep) &&
          normalized.endsWith('.json')
        ) {
          return false
        }
        return true
      },
      // Additional options for stability
      ignorePermissionErrors: true,
      usePolling: false, // Use native file system events
      atomic: true, // Handle atomic writes better
    })

    watcher.on('change', handleChange)
    watcher.on('unlink', handleDelete)
    watcher.on('add', handleAdd)
    watcher.on('error', error =>
      logForDebugging(`[settings] watcher error: ${errorMessage(error)}`, {
        level: 'warn',
      }),
    )
  }

  /**
   * Clean up file watcher. Returns a promise that resolves when chokidar's
   * close() settles — callers that need the watcher fully stopped before
   * removing the watched directory (e.g. test teardown) must await this.
   * Fire-and-forget is still valid where timing doesn't matter.
   */
  function dispose(): Promise<void> {
    disposed = true
    if (unregisterCleanup) {
      unregisterCleanup()
      unregisterCleanup = null
    }
    if (mdmPollTimer) {
      clearInterval(mdmPollTimer)
      mdmPollTimer = null
    }
    for (const timer of pendingDeletions.values()) clearTimeout(timer)
    pendingDeletions.clear()
    realpathToCanonical = new Map()
    lastMdmSnapshot = null
    clearInternalWrites()
    unsubscribeGlobal()
    changed.clear()
    const w = watcher
    watcher = null
    return w ? w.close() : Promise.resolve()
  }

  /** The settings file path that an event on `path` is about. */
  function toCanonicalPath(path: string): string {
    return realpathToCanonical.get(platformPath.normalize(path)) ?? path
  }

  function handleChange(eventPath: string): void {
    const path = toCanonicalPath(eventPath)
    const source = getSourceForPath(path)
    if (!source) return

    // If a deletion was pending for this path (delete-and-recreate pattern),
    // cancel the deletion — we'll process this as a change instead.
    const pendingTimer = pendingDeletions.get(path)
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      pendingDeletions.delete(path)
      logForDebugging(
        `Cancelled pending deletion of ${path} — file was recreated`,
      )
    }

    // Check if this was an internal write
    if (consumeInternalWrite(path, INTERNAL_WRITE_WINDOW_MS)) {
      logForDebugging(
        `Suppressed change to ${path} — echo of our own write within the last ${INTERNAL_WRITE_WINDOW_MS}ms`,
      )
      return
    }

    logForDebugging(
      `Detected change to ${path}${eventPath !== path ? ` (via symlink target ${eventPath})` : ''}`,
    )

    // Fire ConfigChange hook first — if blocked (exit code 2 or decision: 'block'),
    // skip applying the change to the session
    void executeConfigChangeHooks(
      settingSourceToConfigChangeSource(source),
      path,
    ).then(results => {
      if (hasBlockingResult(results)) {
        logForDebugging(`ConfigChange hook blocked change to ${path}`)
        return
      }
      fanOut(source)
    })
  }

  /**
   * Handle a file being re-added (e.g. after a delete-and-recreate). Cancels any
   * pending deletion grace timer and treats the event as a change.
   */
  function handleAdd(eventPath: string): void {
    const path = toCanonicalPath(eventPath)
    const source = getSourceForPath(path)
    if (!source) return

    // Cancel any pending deletion — the file is back
    const pendingTimer = pendingDeletions.get(path)
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      pendingDeletions.delete(path)
      logForDebugging(
        `Cancelled pending deletion of ${path} — file was re-added`,
      )
    }

    // Treat as a change (re-read settings)
    handleChange(eventPath)
  }

  /**
   * Handle a file being deleted. Uses a grace period to absorb delete-and-recreate
   * patterns (e.g. auto-updater, another session starting up). If the file is
   * recreated within the grace period (detected via 'add' or 'change' event),
   * the deletion is cancelled and treated as a normal change instead.
   */
  function handleDelete(eventPath: string): void {
    const path = toCanonicalPath(eventPath)
    const source = getSourceForPath(path)
    if (!source) return

    logForDebugging(`Detected deletion of ${path}`)
    // Watch the directory too, so that a re-created file is found again
    watcher?.add(platformPath.dirname(eventPath))

    // If there's already a pending deletion for this path, let it run
    if (pendingDeletions.has(path)) return

    const timer = setTimeout(processDeletion, deletionGrace, path, source)
    pendingDeletions.set(path, timer)
  }

  function processDeletion(path: string, source: SettingSource): void {
    pendingDeletions.delete(path)

    // Fire ConfigChange hook first — if blocked, skip applying the deletion
    void executeConfigChangeHooks(
      settingSourceToConfigChangeSource(source),
      path,
    ).then(results => {
      if (hasBlockingResult(results)) {
        logForDebugging(`ConfigChange hook blocked deletion of ${path}`)
        return
      }
      fanOut(source)
    })
  }

  /**
   * Start polling for MDM settings changes (registry/plist).
   * Takes a snapshot of current MDM settings and compares on each tick.
   */
  function startMdmPoll(): void {
    // Capture initial snapshot (includes both admin MDM and user-writable HKCU)
    const initial = getMdmSettings()
    const initialHkcu = getHkcuSettings()
    lastMdmSnapshot = jsonStringify({
      mdm: initial.settings,
      hkcu: initialHkcu.settings,
      wslInherits: getWslInheritsWindowsSettings(),
      wslWindowsFile: getWindowsManagedSettingsFingerprint(),
    })

    mdmPollTimer = setInterval(() => {
      if (disposed) return

      void (async () => {
        try {
          const {
            mdm: current,
            hkcu: currentHkcu,
            wslInherits,
          } = await refreshMdmSettings()
          if (disposed) return

          // Update the cache so sync readers pick up new values
          setMdmSettingsCache(current, currentHkcu, wslInherits)
          const currentSnapshot = jsonStringify({
            mdm: current.settings,
            hkcu: currentHkcu.settings,
            wslInherits,
            wslWindowsFile: getWindowsManagedSettingsFingerprint(),
          })

          if (currentSnapshot !== lastMdmSnapshot) {
            lastMdmSnapshot = currentSnapshot
            logForDebugging('Detected MDM settings change via poll')
            fanOut('policySettings')
          }
        } catch (error) {
          logForDebugging(`MDM poll error: ${errorMessage(error)}`)
        }
      })()
    }, mdmPollInterval)

    // Don't let the timer keep the process alive
    mdmPollTimer.unref()
  }

  /**
   * Reset the settings cache, then notify all listeners.
   *
   * The cache reset MUST happen here (single producer), not in each listener
   * (N consumers). Previously, listeners like useSettingsChange and
   * applySettingsChange reset defensively because some notification paths
   * (file-watch at :289/340, MDM poll at :385) did not reset before iterating
   * listeners. That defense caused N-way thrashing when N listeners were
   * subscribed: each listener cleared the cache, re-read from disk (populating
   * it), then the next listener cleared it again — N full disk reloads per
   * notification. Profile showed 5 loadSettingsFromDisk calls in 12ms when
   * remote managed settings resolved at startup.
   *
   * With the reset centralized here, one notification = one disk reload: the
   * first listener to call getSettingsWithErrors() pays the miss and
   * repopulates; all subsequent listeners hit the cache.
   */
  function fanOut(source: SettingSource): void {
    resetSettingsCache()
    try {
      changed.emit(source)
    } catch (error) {
      for (const e of error instanceof AggregateError ? error.errors : [error])
        logError(e)
    }
  }

  /**
   * Manually notify listeners of a settings change.
   * Used for programmatic settings changes (e.g., remote managed settings refresh)
   * that don't involve file system changes.
   */
  function notifyChange(source: SettingSource): void {
    logForDebugging(`Programmatic settings change notification for ${source}`)
    fanOut(source)
  }

  return {
    initialize,
    dispose,
    [Symbol.asyncDispose]: dispose,
    subscribe: changed.subscribe,
    notifyChange,
  }
}

/**
 * Collect settings file paths and the paths to watch: the files' deduplicated
 * parent directories, or on macOS the settings files themselves, with their
 * directory too when one is missing (directories that have to be watched whole
 * stay directories).
 * Returns all potential settings file paths for watched directories, not just those
 * that exist at init time, so that newly-created files are also detected.
 */
async function getWatchTargets(): Promise<{
  dirs: string[]
  settingsFiles: Set<string>
  dropInDir: string | null
  realpathToCanonical: Map<string, string>
}> {
  // Map from directory to all potential settings files in that directory
  const dirToSettingsFiles = new Map<string, Set<string>>()
  const existingDirs = new Set<string>()
  const realpathToCanonical = new Map<string, string>()
  // Directories that are watched themselves even where their settings files
  // could be watched one by one
  const dirsToWatchWhole = new Set<string>()

  for (const source of SETTING_SOURCES) {
    // Skip flagSettings - they're provided via CLI and won't change during the session.
    // Additionally, they may be temp files in $TMPDIR which can contain special files
    // (FIFOs, sockets) that cause the file watcher to hang or error.
    // See: https://github.com/anthropics/claude-code/issues/16469
    if (source === 'flagSettings') {
      continue
    }
    const path = getSettingsFilePathForSource(source)
    if (!path) {
      continue
    }

    const dir = platformPath.dirname(path)

    // Track all potential settings files in each directory
    if (!dirToSettingsFiles.has(dir)) {
      dirToSettingsFiles.set(dir, new Set())
    }
    dirToSettingsFiles.get(dir)!.add(path)

    // Only watch directories that exist, with or without settings files in them
    if (!existingDirs.has(dir)) {
      try {
        const stats = await stat(dir)
        if (stats.isDirectory()) {
          existingDirs.add(dir)
        }
      } catch {
        // Directory doesn't exist, that's fine
      }
    }

    // A settings file that is itself a symlink: watch its target too, so that
    // edits to the target are seen
    try {
      const target = await realpath(path)
      if (target === path) continue
      const realDir = await realpath(dir)
      const targetDir = platformPath.dirname(target)
      // Only a parent directory is a symlink
      if (platformPath.join(realDir, platformPath.basename(path)) === target) {
        continue
      }
      const isSameDir = targetDir === realDir
      const alias = isSameDir
        ? platformPath.join(dir, platformPath.basename(target))
        : target
      // The target is a settings file of its own: leave it to that source
      if (getSourceForPath(alias) !== undefined) continue
      realpathToCanonical.set(alias, path)
      dirsToWatchWhole.add(dir)
      if (isSameDir) {
        dirToSettingsFiles.get(dir)!.add(alias)
      } else {
        if (!dirToSettingsFiles.has(targetDir)) {
          dirToSettingsFiles.set(targetDir, new Set())
        }
        dirToSettingsFiles.get(targetDir)!.add(alias)
        existingDirs.add(targetDir)
        dirsToWatchWhole.add(targetDir)
      }
    } catch {
      // The settings file doesn't exist
    }
  }

  // For watched directories, include ALL potential settings file paths
  // This ensures files created after init are also detected
  const settingsFiles = new Set<string>()
  for (const dir of existingDirs) {
    const filesInDir = dirToSettingsFiles.get(dir)
    if (filesInDir) {
      for (const file of filesInDir) {
        settingsFiles.add(file)
      }
    }
  }

  // Also watch the managed-settings.d/ drop-in directory for policy fragments.
  // We add it as a separate watched directory so chokidar's depth:0 watches
  // its immediate children (the .json files). Any .json file inside it maps
  // to the 'policySettings' source.
  let dropInDir: string | null = null
  const managedDropIn = getManagedSettingsDropInDir()
  try {
    const stats = await stat(managedDropIn)
    if (stats.isDirectory()) {
      existingDirs.add(managedDropIn)
      dropInDir = managedDropIn
      dirsToWatchWhole.add(managedDropIn)
    }
  } catch {
    // Drop-in directory doesn't exist, that's fine
  }

  // On macOS a settings directory that does not have to be watched whole is
  // replaced by the settings files in it; with one missing it is watched too
  const watchFiles = getPlatform() === 'macos'
  const watchPaths = new Set<string>()
  for (const dir of existingDirs) {
    const filesInDir = dirToSettingsFiles.get(dir)
    if (!filesInDir || !watchFiles || dirsToWatchWhole.has(dir)) {
      watchPaths.add(dir)
      continue
    }
    let hasMissingFile = false
    for (const file of filesInDir) {
      try {
        if ((await stat(file)).isFile()) watchPaths.add(file)
        else hasMissingFile = true
      } catch {
        hasMissingFile = true
      }
    }
    if (hasMissingFile) watchPaths.add(dir)
  }

  return {
    dirs: [...watchPaths],
    settingsFiles,
    dropInDir,
    realpathToCanonical,
  }
}

function settingSourceToConfigChangeSource(
  source: SettingSource,
): ConfigChangeSource {
  switch (source) {
    case 'userSettings':
      return 'user_settings'
    case 'projectSettings':
      return 'project_settings'
    case 'localSettings':
      return 'local_settings'
    case 'flagSettings':
    case 'policySettings':
      return 'policy_settings'
  }
}

function getSourceForPath(path: string): SettingSource | undefined {
  // Normalize path because chokidar uses forward slashes on Windows
  const normalizedPath = platformPath.normalize(path)

  // Check if the path is inside the managed-settings.d/ drop-in directory
  const dropInDir = getManagedSettingsDropInDir()
  if (normalizedPath.startsWith(dropInDir + platformPath.sep)) {
    return 'policySettings'
  }

  return SETTING_SOURCES.find(
    source => getSettingsFilePathForSource(source) === normalizedPath,
  )
}

export const settingsChangeDetector = createSettingsChangeDetector()
