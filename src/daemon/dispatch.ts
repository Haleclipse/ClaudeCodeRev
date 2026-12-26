// Daemon side of the dispatch directory, the file fallback used when a client
// cannot dispatch over the control socket.
import chokidar from 'chokidar'
import { once } from 'events'
import { lstat, mkdir, readdir, readFile, rename, unlink } from 'fs/promises'
import { basename, join } from 'path'
import {
  logFeatureBad,
  logFeatureOk,
  withFeatureHealth,
} from '../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { logForDebugging } from '../utils/debug.js'
import { getErrnoCode, isENOENT } from '../utils/errors.js'
import { getPlatform } from '../utils/platform.js'
import { withTimeout } from '../utils/sleep.js'
import { jsonParse } from '../utils/slowOperations.js'
import { getDaemonDispatchDir, getDaemonDispatchRejectedDir } from './paths.js'
import { type Dispatch, dispatchSchema } from './protocol.js'

const DISPATCH_MAX_AGE_MS = 86400000
const DISPATCH_MAX_BYTES = 262144

async function rejectDispatchFile(
  path: string,
  reason: string,
): Promise<void> {
  await mkdir(getDaemonDispatchRejectedDir(), {
    recursive: true,
    mode: 0o700,
  }).catch(() => {})
  await rename(
    path,
    join(getDaemonDispatchRejectedDir(), basename(path)),
  ).catch(() => unlink(path).catch(() => {}))
  logForDebugging(`[bg-dispatch] rejected ${basename(path)}: ${reason}`, {
    level: 'warn',
  })
  logEvent('tengu_bg_dispatch_rejected', {
    reason: reason.slice(
      0,
      100,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

/** Hand one dispatch file to `onDispatch` and delete it, or reject it. */
async function processDispatchFile(
  path: string,
  onDispatch: (dispatch: Dispatch) => void,
): Promise<void> {
  let stats
  try {
    stats = await lstat(path)
  } catch (error) {
    if (isENOENT(error)) return
    logFeatureBad('daemon_bg_dispatch_ingest', 'read_failed')
    return rejectDispatchFile(path, getErrnoCode(error) ?? 'unknown')
  }
  if (stats.isSymbolicLink()) {
    logFeatureBad('daemon_bg_dispatch_ingest', 'symlink')
    return rejectDispatchFile(path, 'symlink')
  }
  if (stats.size > DISPATCH_MAX_BYTES) {
    logFeatureBad('daemon_bg_dispatch_ingest', 'oversized')
    return rejectDispatchFile(path, `oversized (${stats.size} bytes)`)
  }
  let content: string
  try {
    content = await readFile(path, 'utf8')
  } catch (error) {
    if (isENOENT(error)) return
    logFeatureBad('daemon_bg_dispatch_ingest', 'read_failed')
    return rejectDispatchFile(path, getErrnoCode(error) ?? 'unknown')
  }
  let parsed: unknown
  let isJson = true
  try {
    parsed = jsonParse(content)
  } catch {
    parsed = undefined
    isJson = false
  }
  const result = dispatchSchema().safeParse(parsed)
  if (!result.success) {
    logFeatureBad('daemon_bg_dispatch_ingest', isJson ? 'schema' : 'bad_json')
    return rejectDispatchFile(path, 'schema')
  }
  if (Date.now() - result.data.createdAt > DISPATCH_MAX_AGE_MS) {
    logFeatureBad('daemon_bg_dispatch_ingest', 'stale')
    return rejectDispatchFile(path, 'stale')
  }
  onDispatch(result.data)
  logFeatureOk('daemon_bg_dispatch_ingest')
  await unlink(path).catch(() => {})
}

async function drainDispatchDir(
  onDispatch: (dispatch: Dispatch) => void,
): Promise<void> {
  let names: string[]
  try {
    names = await readdir(getDaemonDispatchDir())
  } catch (error) {
    if (isENOENT(error)) return
    throw error
  }
  for (const name of names) {
    if (name.startsWith('.') || isTempFile(name) || name === 'rejected') {
      continue
    }
    await processDispatchFile(join(getDaemonDispatchDir(), name), onDispatch)
  }
}

// A file still being written by an atomic write
function isTempFile(name: string): boolean {
  return name.endsWith('.tmp') || name.includes('.tmp.')
}

/** watchDispatchDir, reported as daemon_bg_watcher_start. */
export async function startDispatchWatcher(
  onDispatch: (dispatch: Dispatch) => void,
): Promise<{ close(): Promise<void> }> {
  return withFeatureHealth('daemon_bg_watcher_start', () =>
    watchDispatchDir(onDispatch),
  )
}

export async function watchDispatchDir(
  onDispatch: (dispatch: Dispatch) => void,
): Promise<{ close(): Promise<void> }> {
  await mkdir(getDaemonDispatchDir(), { recursive: true, mode: 0o700 }).catch(
    () => {},
  )
  const platform = getPlatform()
  const usePolling = platform === 'macos'
  const watcher = chokidar.watch(getDaemonDispatchDir(), {
    ignoreInitial: true,
    depth: 0,
    usePolling,
    interval: 100,
    ignored: path =>
      isTempFile(basename(path)) || basename(path) === 'rejected',
    ...(platform === 'windows' && {
      awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 20 },
    }),
  })
  watcher.on('add', path => {
    processDispatchFile(path, onDispatch).catch(error =>
      logForDebugging(`[bg-dispatch] ${error}`, { level: 'error' }),
    )
  })
  watcher.on('error', error => {
    logForDebugging(`[bg-dispatch] watcher error: ${error}`, {
      level: 'error',
    })
    logEvent('tengu_bg_dispatch_watcher_failed', {
      errno: (getErrnoCode(error) ??
        'unknown') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  })
  await withTimeout(
    once(watcher, 'ready'),
    5000,
    'chokidar ready',
  ).catch(error =>
    logForDebugging(`[bg-dispatch] watcher ready wait: ${error}`),
  )
  await drainDispatchDir(onDispatch).catch(error => {
    logForDebugging(`[bg-dispatch] cold-start drain: ${error}`, {
      level: 'error',
    })
    logEvent('tengu_bg_dispatch_watcher_failed', {
      errno: (getErrnoCode(error) ??
        'unknown') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  })
  return { close: () => watcher.close() }
}
