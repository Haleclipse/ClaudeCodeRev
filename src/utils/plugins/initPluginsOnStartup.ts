import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { registerCleanup } from '../cleanupRegistry.js'
import { profileCheckpoint } from '../startupProfiler.js'
import { cleanupOrphanedPluginVersionsInBackground } from './cacheUtils.js'
import { initializeVersionedPlugins } from './installedPluginsManager.js'
import { getGlobExclusionsForPluginCache } from './orphanedPluginFilter.js'

/**
 * Starts the versioned plugins system (triggers V1→V2 migration if needed),
 * then runs orphan GC, THEN warms the Grep/Glob exclusion cache. Sequencing
 * matters: the warmup scans disk for .orphaned_at markers, so it must see the
 * GC's Pass 1 (remove markers from reinstalled versions) and Pass 2 (stamp
 * unmarked orphans) already applied. The warm also lands before autoupdate
 * (fires on first submit in REPL) can orphan this session's active version
 * underneath us.
 *
 * Nothing is awaited here. With `deferToCleanup`, the exit cleanup waits for
 * the plugin sync.
 */
export function initPluginsOnStartup({
  deferToCleanup,
}: {
  deferToCleanup: boolean
}): (() => void) | undefined {
  const start = performance.now()
  const initialized = initializeVersionedPlugins()
  void initialized.then(async () => {
    logEvent('tengu_timer', {
      event:
        'plugins_init' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      durationMs: Math.round(performance.now() - start),
      headless: deferToCleanup,
    })
    profileCheckpoint('action_after_plugins_init')
    await cleanupOrphanedPluginVersionsInBackground()
    void getGlobExclusionsForPluginCache()
  })
  if (deferToCleanup) return registerCleanup(() => initialized)
  return
}
