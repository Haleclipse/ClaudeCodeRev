import { feature } from 'bun:bundle'
import { stat, writeFile } from 'fs/promises'
import { join } from 'path'
import { getIsInteractive, getLastInteractionTime } from '../bootstrap/state.js'
import { enableMemoryLastReadStamps } from '../memdir/memoryStamps.js'
import { initAutoDream } from '../services/autoDream/autoDream.js'
import {
  cleanupNpmCacheForAnthropicPackages,
  cleanupOldMessageFilesInBackground,
  cleanupOldVersionsThrottled,
} from './cleanup.js'
import { logForDebugging } from './debug.js'
import { ensureDeepLinkProtocolRegistered } from './deepLink/registerProtocol.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { isSystemError } from './errors.js'
import { logError } from './log.js'
import { cleanupOldVersions } from './nativeInstaller/index.js'
import { autoUpdateMarketplacesAndPluginsInBackground } from './plugins/pluginAutoupdate.js'

// 24 hours in milliseconds
const RECURRING_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000

// How long a run is put off before the next try: 10 minutes.
export const DELAY_VERY_SLOW_OPERATIONS_THAT_HAPPEN_EVERY_SESSION =
  10 * 60 * 1000

// The first run comes soon after start
export const STALE_CLEANUP_CATCHUP_DELAY_MS = 5000

/** Whether `.last-cleanup` was written within the last 24 hours. */
export async function isLastCleanupSentinelFresh(): Promise<boolean> {
  try {
    const sentinel = await stat(
      join(getClaudeConfigHomeDir(), '.last-cleanup'),
    )
    return Date.now() - sentinel.mtimeMs < RECURRING_CLEANUP_INTERVAL_MS
  } catch {
    return false
  }
}

export async function startBackgroundHousekeeping(): Promise<void> {
  if (feature('EXTRACT_MEMORIES')) {
    const { initExtractMemories } = await import(
      '../services/extractMemories/extractMemories.js'
    )
    initExtractMemories()
  }
  enableMemoryLastReadStamps()
  initAutoDream()
  void autoUpdateMarketplacesAndPluginsInBackground()
  if (getIsInteractive()) {
    void ensureDeepLinkProtocolRegistered()
  }

  let needsCleanup = true,
    sentinelChecked = false
  async function runVerySlowOps(): Promise<void> {
    // If the user did something in the last minute, don't make them wait for these slow operations to run.
    if (
      getIsInteractive() &&
      getLastInteractionTime() > Date.now() - 1000 * 60
    ) {
      setTimeout(
        runVerySlowOps,
        DELAY_VERY_SLOW_OPERATIONS_THAT_HAPPEN_EVERY_SESSION,
      ).unref()
      return
    }

    if (needsCleanup) {
      // The first pass waits another round while the sentinel is fresh
      if (!sentinelChecked) {
        sentinelChecked = true
        if (await isLastCleanupSentinelFresh()) {
          setTimeout(
            runVerySlowOps,
            DELAY_VERY_SLOW_OPERATIONS_THAT_HAPPEN_EVERY_SESSION,
          ).unref()
          return
        }
      }
      needsCleanup = false
      await cleanupOldMessageFilesInBackground()
      await writeFile(
        join(getClaudeConfigHomeDir(), '.last-cleanup'),
        new Date().toISOString(),
      ).catch(error =>
        isSystemError(error)
          ? logForDebugging(
              `.last-cleanup write failed: ${error.code} ${error.message}`,
              { level: 'error' },
            )
          : logError(error),
      )
    }

    // If the user did something in the last minute, don't make them wait for these slow operations to run.
    if (
      getIsInteractive() &&
      getLastInteractionTime() > Date.now() - 1000 * 60
    ) {
      setTimeout(
        runVerySlowOps,
        DELAY_VERY_SLOW_OPERATIONS_THAT_HAPPEN_EVERY_SESSION,
      ).unref()
      return
    }

    await cleanupOldVersions()
  }

  setTimeout(runVerySlowOps, STALE_CLEANUP_CATCHUP_DELAY_MS).unref()

  // For long-running sessions, schedule recurring cleanup every 24 hours.
  // Both cleanup functions use marker files and locks to throttle to once per day
  // and skip immediately if another process holds the lock.
  if (process.env.USER_TYPE === 'ant') {
    const interval = setInterval(() => {
      void cleanupNpmCacheForAnthropicPackages()
      void cleanupOldVersionsThrottled()
    }, RECURRING_CLEANUP_INTERVAL_MS)

    // Don't let this interval keep the process alive
    interval.unref()
  }
}
