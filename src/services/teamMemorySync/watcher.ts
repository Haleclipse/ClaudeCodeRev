/**
 * Team Memory File Watcher
 *
 * Watches the team memory directory for changes and triggers
 * a debounced push to the server when files are modified.
 * Performs an initial pull on startup, then starts watching the directory so
 * first-time writes to a fresh repo get picked up.
 */

import { feature } from 'bun:bundle'
import chokidar, { type FSWatcher } from 'chokidar'
import { mkdir } from 'fs/promises'
import {
  getTeamMemPath,
  isTeamMemoryEnabled,
} from '../../memdir/teamMemPaths.js'
import { registerCleanup } from '../../utils/cleanupRegistry.js'
import { checkHasTrustDialogAccepted } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage } from '../../utils/errors.js'
import { getGithubRepo } from '../../utils/git.js'
import { logFeatureOk } from '../analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import {
  createSyncState,
  isTeamMemorySyncAvailable,
  pullTeamMemory,
  pushTeamMemory,
  type SyncState,
} from './index.js'
import type { TeamMemorySyncPushResult } from './types.js'

const DEBOUNCE_MS = 2000 // Wait 2s after last change before pushing
const WATCHER_USE_POLLING = typeof Bun !== 'undefined'
const WATCHER_POLL_INTERVAL_MS = 2000

// ─── Watcher state ──────────────────────────────────────────
let watcher: FSWatcher | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let pushInProgress = false
let hasPendingChanges = false
let currentPushPromise: Promise<void> | null = null
let watcherStarted = false

// Set after a push fails for a reason that can't self-heal on retry.
// Prevents watch events from other sessions' writes to the shared team
// dir driving an infinite retry loop (BQ Mar 14-16: one no_oauth device
// emitted 167K push events over 2.5 days). Cleared on unlink — file deletion
// is a recovery action for the too-many-entries case, and for no_oauth the
// suppression persisting until session restart is correct.
let pushSuppressedReason: string | null = null

// Suppression reasons that deleting a file can fix (413 / too many entries).
// Only these are cleared on unlink; the rest last for the session.
export const UNLINK_RECOVERABLE_REASONS = new Set([
  'http_413',
  'team_memory_too_many_entries',
])

/**
 * Permanent = retry without user action will fail the same way.
 * - no_oauth: pre-request client check, no status code
 * - 4xx except 409/429: client error (404 missing repo, 413 too many
 *   entries, 403 permission). 409 is a transient conflict — server state
 *   changed under us, a fresh push after next pull can succeed. 429 is a
 *   rate limit — watcher-driven backoff is fine.
 */
export function isPermanentFailure(r: TeamMemorySyncPushResult): boolean {
  if (r.errorType === 'no_oauth') return true
  if (
    r.httpStatus !== undefined &&
    r.httpStatus >= 400 &&
    r.httpStatus < 500 &&
    r.httpStatus !== 409 &&
    r.httpStatus !== 429
  ) {
    return true
  }
  return false
}

// Sync state owned by the watcher — shared across all sync operations.
let syncState: SyncState | null = null

/**
 * Execute the push and track its lifecycle.
 * Push is read-only on disk (delta+probe, no merge writes), so no event
 * suppression is needed — edits arriving mid-push hit schedulePush() and
 * the debounce re-arms after this push completes.
 */
async function executePush(): Promise<void> {
  if (!syncState) {
    return
  }
  pushInProgress = true
  try {
    const result = await pushTeamMemory(syncState)
    if (result.success) {
      hasPendingChanges = false
    }
    if (result.success && result.filesUploaded > 0) {
      logForDebugging(
        `team-memory-watcher: pushed ${result.filesUploaded} files`,
        { level: 'info' },
      )
    } else if (!result.success) {
      logForDebugging(`team-memory-watcher: push failed: ${result.error}`, {
        level: 'warn',
      })
      if (isPermanentFailure(result) && pushSuppressedReason === null) {
        pushSuppressedReason =
          result.serverErrorCode ??
          (result.httpStatus !== undefined
            ? `http_${result.httpStatus}`
            : (result.errorType ?? 'unknown'))
        if (
          result.serverErrorCode === 'team_memory_group_acl_denied' ||
          result.serverErrorCode === 'team_memory_group_acl_unconfigured'
        ) {
          logForDebugging(
            `team-memory-watcher: ${result.serverMessage || 'Team memory is restricted to specific groups for your organization.'} Contact your administrator for access.`,
            { level: 'warn' },
          )
        }
        const recoveryHint = UNLINK_RECOVERABLE_REASONS.has(
          pushSuppressedReason,
        )
          ? ' (recoverable via file deletion)'
          : ''
        logForDebugging(
          `team-memory-watcher: suppressing retry for the rest of this session (${pushSuppressedReason})${recoveryHint}`,
          { level: 'warn' },
        )
        logEvent('tengu_team_mem_push_suppressed', {
          reason:
            pushSuppressedReason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          ...(result.httpStatus && { status: result.httpStatus }),
          ...(result.serverMessage !== undefined && {
            server_message:
              result.serverMessage as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          }),
          ...(result.serverErrorCode !== undefined && {
            server_error_code:
              result.serverErrorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          }),
          ...(result.serverErrorType !== undefined && {
            server_error_type:
              result.serverErrorType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          }),
        })
      }
    }
  } catch (e) {
    logForDebugging(`team-memory-watcher: push error: ${errorMessage(e)}`, {
      level: 'warn',
    })
  } finally {
    pushInProgress = false
    currentPushPromise = null
  }
}

/**
 * Debounced push: waits for writes to settle, then pushes once.
 */
function schedulePush(): void {
  if (pushSuppressedReason !== null) return
  hasPendingChanges = true
  if (debounceTimer) {
    clearTimeout(debounceTimer)
  }
  debounceTimer = setTimeout(() => {
    if (pushInProgress) {
      schedulePush()
      return
    }
    currentPushPromise = executePush()
  }, DEBOUNCE_MS)
}

/**
 * Start watching the team memory directory for changes.
 *
 * Uses chokidar; under Bun it polls every 2s (WATCHER_USE_POLLING,
 * WATCHER_POLL_INTERVAL_MS). chokidar 4+ dropped fsevents, and Bun's
 * `fs.watch` fallback uses kqueue, which requires one open fd per watched
 * file — with 500+ team memory files that's 500+ permanently-held fds
 * (confirmed via lsof + repro).
 *
 * Subdirectories are watched too: team memory supports them
 * (validateTeamMemKey, pushTeamMemory's walkDir).
 *
 * `add`, `change` and `unlink` each schedule a push. `unlink` also clears the
 * suppression reasons that deleting a file can fix (the too-many-entries
 * recovery path). For `no_oauth` suppression nothing is cleared: no_oauth
 * users don't delete team memory files to recover, they restart with auth.
 */
async function startFileWatcher(teamDir: string): Promise<void> {
  if (watcherStarted) {
    return
  }
  watcherStarted = true

  // pullTeamMemory returns early without creating the dir for fresh repos
  // with no server content (index.ts isEmpty path). mkdir with
  // recursive:true is idempotent — no existence check needed.
  await mkdir(teamDir, { recursive: true }).catch(err =>
    logForDebugging(
      `team-memory-watcher: mkdir ${teamDir} failed: ${errorMessage(err)}`,
      { level: 'warn' },
    ),
  )

  watcher = chokidar.watch(teamDir, {
    persistent: true,
    ignoreInitial: true,
    usePolling: WATCHER_USE_POLLING,
    interval: WATCHER_POLL_INTERVAL_MS,
    ignorePermissionErrors: true,
  })
  watcher.on('add', schedulePush)
  watcher.on('change', schedulePush)
  watcher.on('unlink', () => {
    if (
      pushSuppressedReason !== null &&
      UNLINK_RECOVERABLE_REASONS.has(pushSuppressedReason)
    ) {
      logForDebugging(
        `team-memory-watcher: unlink cleared suppression (was: ${pushSuppressedReason})`,
        { level: 'info' },
      )
      pushSuppressedReason = null
    }
    schedulePush()
  })
  watcher.on('error', err => {
    logForDebugging(
      `team-memory-watcher: watcher error: ${errorMessage(err)}`,
      { level: 'warn' },
    )
  })
  logForDebugging(`team-memory-watcher: watching ${teamDir}`, {
    level: 'debug',
  })

  registerCleanup(async () => stopTeamMemoryWatcher())
}

/**
 * Start the team memory sync system.
 *
 * Returns early (before creating any state) if:
 *   - TEAMMEM build flag is off
 *   - the workspace trust dialog has not been accepted
 *   - team memory is disabled (isTeamMemoryEnabled)
 *   - OAuth is not available (isTeamMemorySyncAvailable)
 *   - the current repo has no github.com remote
 *
 * The repo slug is resolved once here and kept in the sync state; push and
 * pull use it instead of resolving the remote again. Team memory is
 * GitHub-scoped on the server side, so non-github.com remotes can never
 * sync anyway.
 *
 * Pulls from server, then starts the file watcher unconditionally.
 * The watcher must start even when the server has no content yet
 * (fresh EAP repo) — otherwise Claude's first team-memory write
 * depends entirely on PostToolUse hooks firing notifyTeamMemoryWrite,
 * which is a chicken-and-egg: Claude's write rate is low enough that
 * a fresh partner can sit in the bootstrap dead zone for days.
 */
export async function startTeamMemoryWatcher(): Promise<void> {
  if (!feature('TEAMMEM')) {
    return
  }
  if (!checkHasTrustDialogAccepted()) return
  if (!isTeamMemoryEnabled() || !isTeamMemorySyncAvailable()) {
    return
  }
  const repoSlug = await getGithubRepo()
  if (!repoSlug) {
    logForDebugging(
      'team-memory-watcher: no github.com remote, skipping sync',
      { level: 'debug' },
    )
    return
  }

  syncState = createSyncState(repoSlug)

  // Initial pull from server (runs before the watcher starts, so its disk
  // writes won't trigger schedulePush)
  let initialPullSuccess = false
  let initialFilesPulled = 0
  let initialFilesReaped = 0
  let serverHasContent = false
  try {
    const pullResult = await pullTeamMemory(syncState)
    initialPullSuccess = pullResult.success
    serverHasContent = pullResult.entryCount > 0
    if (
      pullResult.success &&
      (pullResult.filesWritten > 0 || pullResult.filesReaped > 0)
    ) {
      initialFilesPulled = pullResult.filesWritten
      initialFilesReaped = pullResult.filesReaped
      logForDebugging(
        `team-memory-watcher: initial pull got ${pullResult.filesWritten} files` +
          (pullResult.filesReaped > 0
            ? `, reaped ${pullResult.filesReaped} tombstoned`
            : ''),
        { level: 'info' },
      )
    }
  } catch (e) {
    logForDebugging(
      `team-memory-watcher: initial pull failed: ${errorMessage(e)}`,
      { level: 'warn' },
    )
  }

  // Always start the watcher. Watching an empty dir is cheap,
  // and the alternative (lazy start on notifyTeamMemoryWrite) creates
  // a bootstrap dead zone for fresh repos.
  await startFileWatcher(getTeamMemPath())
  logFeatureOk('team_memory_sync_watcher_start')

  logEvent('tengu_team_mem_sync_started', {
    initial_pull_success: initialPullSuccess,
    initial_files_pulled: initialFilesPulled,
    initial_files_reaped: initialFilesReaped,
    // Kept for dashboard continuity; now always true when this event fires.
    watcher_started: true,
    server_has_content: serverHasContent,
  })
}

/**
 * Call this when a team memory file is written (e.g. from PostToolUse hooks).
 * Schedules a push explicitly in case fs.watch misses the write —
 * a file written in the same tick the watcher starts may not fire an
 * event, and some platforms coalesce rapid successive writes.
 * If the watcher does fire, the debounce timer just resets.
 */
export async function notifyTeamMemoryWrite(): Promise<void> {
  if (!syncState) {
    return
  }
  schedulePush()
}

/**
 * Stop the file watcher and flush pending changes.
 * Note: runs within the 2s graceful shutdown budget, so the flush
 * is best-effort — if the HTTP PUT doesn't complete in time,
 * process.exit() will kill it.
 */
export async function stopTeamMemoryWatcher(): Promise<void> {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (watcher) {
    await watcher.close().catch(() => {})
    watcher = null
  }
  // Await any in-flight push
  if (currentPushPromise) {
    try {
      await currentPushPromise
    } catch {
      // Ignore errors during shutdown
    }
  }
  // Flush pending changes that were debounced but not yet pushed
  if (hasPendingChanges && syncState && pushSuppressedReason === null) {
    try {
      await pushTeamMemory(syncState)
    } catch {
      // Best-effort — shutdown may kill this
    }
  }
}

/**
 * Test-only: reset module state and optionally seed syncState.
 * The feature('TEAMMEM') gate at the top of startTeamMemoryWatcher() is
 * always false in bun test, so tests can't set syncState through the normal
 * path. This helper lets tests drive notifyTeamMemoryWrite() /
 * stopTeamMemoryWatcher() directly.
 *
 * `skipWatcher: true` marks the watcher as already-started without actually
 * starting it. Tests that only exercise the schedulePush/flush path don't
 * need a real watcher.
 */
export function _resetWatcherStateForTesting(opts?: {
  syncState?: SyncState
  skipWatcher?: boolean
  pushSuppressedReason?: string | null
}): void {
  watcher = null
  debounceTimer = null
  pushInProgress = false
  hasPendingChanges = false
  currentPushPromise = null
  watcherStarted = opts?.skipWatcher ?? false
  pushSuppressedReason = opts?.pushSuppressedReason ?? null
  syncState = opts?.syncState ?? null
}

/**
 * Test-only: start the real file watcher on a specified directory.
 * Used by the fd-count regression test — startTeamMemoryWatcher() is gated
 * by feature('TEAMMEM') which is false under bun test.
 */
export function _startFileWatcherForTesting(dir: string): Promise<void> {
  return startFileWatcher(dir)
}
