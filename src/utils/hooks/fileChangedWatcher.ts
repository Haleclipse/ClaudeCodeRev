import chokidar, { type FSWatcher } from 'chokidar'
import { isAbsolute, join } from 'path'
import { getMainThreadAgentHooks } from '../../bootstrap/state.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import { uniq } from '../array.js'
import { registerCleanup } from '../cleanupRegistry.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import {
  executeCwdChangedHooks,
  executeFileChangedHooks,
  type HookOutsideReplResult,
} from '../hooks.js'
import { clearCwdEnvFiles } from '../sessionEnvironment.js'
import {
  getHooksConfigFromSnapshot,
  shouldAllowManagedHooksOnly,
} from './hooksConfigSnapshot.js'

export type FileChangedWatcher = {
  initialize(cwd: string): void
  setEnvHookNotifier(
    cb: ((text: string, isError: boolean) => void) | null,
  ): void
  updateWatchPaths(paths: string[]): void
  onCwdChanged(oldCwd: string, newCwd: string): Promise<void>
  dispose(): void
  [Symbol.dispose](): void
}

export function createFileChangedWatcher(): FileChangedWatcher {
  let watcher: FSWatcher | null = null
  let currentCwd: string
  let dynamicWatchPaths: string[] = []
  let dynamicWatchPathsSorted: string[] = []
  let initialized = false
  let hasEnvHooks = false
  let notifyCallback: ((text: string, isError: boolean) => void) | null =
    null
  let unregisterCleanup: (() => void) | null = null

  function setEnvHookNotifier(
    cb: ((text: string, isError: boolean) => void) | null,
  ): void {
    notifyCallback = cb
  }

  function initialize(cwd: string): void {
    if (initialized) return
    initialized = true
    currentCwd = cwd

    const config = getHooksConfigFromSnapshot()
    hasEnvHooks =
      (config?.CwdChanged?.length ?? 0) > 0 ||
      (config?.FileChanged?.length ?? 0) > 0

    if (hasEnvHooks) {
      unregisterCleanup = registerCleanup(dispose)
    }

    const paths = resolveWatchPaths(config)
    if (paths.length === 0) return

    startWatching(paths)
  }

  function resolveWatchPaths(
    config?: ReturnType<typeof getHooksConfigFromSnapshot>,
  ): string[] {
    const snapshotMatchers =
      (config ?? getHooksConfigFromSnapshot())?.FileChanged ?? []
    const agentMatchers = shouldAllowManagedHooksOnly()
      ? []
      : (getMainThreadAgentHooks()?.FileChanged ?? [])
    const matchers = [...snapshotMatchers, ...agentMatchers]

    // Matcher field: filenames to watch in cwd, pipe-separated (e.g. ".envrc|.env")
    const staticPaths: string[] = []
    for (const m of matchers) {
      if (!m.matcher) continue
      for (const name of m.matcher.split('|').map(s => s.trim())) {
        if (!name) continue
        staticPaths.push(isAbsolute(name) ? name : join(currentCwd, name))
      }
    }

    // Combine static matcher paths with dynamic paths from hook output
    return uniq([...staticPaths, ...dynamicWatchPaths])
  }

  function startWatching(paths: string[]): void {
    logForDebugging(`FileChanged: watching ${paths.length} paths`)
    watcher = chokidar.watch(paths, {
      persistent: true,
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 200 },
      ignorePermissionErrors: true,
    })
    watcher.on('change', p => handleFileEvent(p, 'change'))
    watcher.on('add', p => handleFileEvent(p, 'add'))
    watcher.on('unlink', p => handleFileEvent(p, 'unlink'))
    // Whether this watcher's start outcome has been recorded
    let startReported = false
    watcher.on('error', error => {
      if (!startReported) {
        startReported = true
        logFeatureBad('file_watcher_start', 'fs_error')
      }
      logForDebugging(`FileChanged: watcher error: ${errorMessage(error)}`, {
        level: 'warn',
      })
    })
    watcher.on('ready', () => {
      if (!startReported) {
        startReported = true
        logFeatureOk('file_watcher_start')
      }
    })
  }

  function handleFileEvent(
    path: string,
    event: 'change' | 'add' | 'unlink',
  ): void {
    logForDebugging(`FileChanged: ${event} ${path}`)
    void executeFileChangedHooks(path, event)
      .then(({ results, watchPaths, systemMessages }) => {
        logFeatureOk('file_watcher_change_detected')
        if (watchPaths.length > 0) {
          updateWatchPaths(watchPaths)
        }
        for (const msg of systemMessages) {
          notifyCallback?.(msg, false)
        }
        for (const r of results) {
          if (!r.succeeded && r.output) {
            notifyCallback?.(r.output, true)
          }
        }
      })
      .catch(e => {
        logFeatureBad('file_watcher_change_detected', 'hook_exec_failed')
        const msg = errorMessage(e)
        logForDebugging(`FileChanged hook failed: ${msg}`, {
          level: 'error',
        })
        notifyCallback?.(msg, true)
      })
  }

  function updateWatchPaths(paths: string[]): void {
    if (!initialized) return
    const sorted = paths.slice().sort()
    if (
      sorted.length === dynamicWatchPathsSorted.length &&
      sorted.every((p, i) => p === dynamicWatchPathsSorted[i])
    ) {
      return
    }
    dynamicWatchPaths = paths
    dynamicWatchPathsSorted = sorted
    restartWatching()
  }

  function restartWatching(): void {
    if (watcher) {
      void watcher.close()
      watcher = null
    }
    const paths = resolveWatchPaths()
    if (paths.length > 0) {
      startWatching(paths)
    }
  }

  async function onCwdChanged(oldCwd: string, newCwd: string): Promise<void> {
    if (oldCwd === newCwd) return

    // Re-evaluate from the current snapshot so mid-session hook changes are picked up
    const config = getHooksConfigFromSnapshot()
    const agentConfig = shouldAllowManagedHooksOnly()
      ? undefined
      : getMainThreadAgentHooks()
    const currentHasEnvHooks =
      (config?.CwdChanged?.length ?? 0) > 0 ||
      (config?.FileChanged?.length ?? 0) > 0 ||
      (agentConfig?.CwdChanged?.length ?? 0) > 0 ||
      (agentConfig?.FileChanged?.length ?? 0) > 0
    if (!currentHasEnvHooks) return
    currentCwd = newCwd

    await clearCwdEnvFiles()
    const hookResult = await executeCwdChangedHooks(oldCwd, newCwd).catch(
      e => {
        const msg = errorMessage(e)
        logForDebugging(`CwdChanged hook failed: ${msg}`, {
          level: 'error',
        })
        notifyCallback?.(msg, true)
        return {
          results: [] as HookOutsideReplResult[],
          watchPaths: [] as string[],
          systemMessages: [] as string[],
        }
      },
    )
    dynamicWatchPaths = hookResult.watchPaths
    dynamicWatchPathsSorted = hookResult.watchPaths.slice().sort()
    for (const msg of hookResult.systemMessages) {
      notifyCallback?.(msg, false)
    }
    for (const r of hookResult.results) {
      if (!r.succeeded && r.output) {
        notifyCallback?.(r.output, true)
      }
    }

    // Re-resolve matcher paths against the new cwd
    if (initialized) {
      restartWatching()
    }
  }

  function dispose(): void {
    if (unregisterCleanup) {
      unregisterCleanup()
      unregisterCleanup = null
    }
    if (watcher) {
      void watcher.close()
      watcher = null
    }
    dynamicWatchPaths = []
    dynamicWatchPathsSorted = []
    initialized = false
    hasEnvHooks = false
    notifyCallback = null
  }

  return {
    initialize,
    setEnvHookNotifier,
    updateWatchPaths,
    onCwdChanged,
    dispose,
    [Symbol.dispose]: dispose,
  }
}

const fileChangedWatcher = createFileChangedWatcher()

export const initializeFileChangedWatcher = fileChangedWatcher.initialize
export const setEnvHookNotifier = fileChangedWatcher.setEnvHookNotifier
export const updateWatchPaths = fileChangedWatcher.updateWatchPaths
export const onCwdChangedForHooks = fileChangedWatcher.onCwdChanged

export function resetFileChangedWatcherForTesting(): void {
  fileChangedWatcher.dispose()
}
