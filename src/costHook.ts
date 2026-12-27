import { useEffect } from 'react'
import { getIsRemoteMode } from './bootstrap/state.js'
import { formatTotalCost, saveCurrentSessionCosts } from './cost-tracker.js'
import { getVersionBase } from './services/analytics/metadata.js'
import { hasConsoleBillingAccess } from './utils/billing.js'
import {
  getCurrentProjectConfig,
  saveCurrentProjectConfig,
} from './utils/config.js'
import type { FpsMetrics } from './utils/fpsTracker.js'
import { isShuttingDown } from './utils/gracefulShutdown.js'

export function useCostSummary(
  getFpsMetrics?: () => FpsMetrics | undefined,
): void {
  useEffect(() => {
    if (getIsRemoteMode()) return
    // Stays false unless this session reaches saveCurrentSessionCosts during
    // graceful shutdown (which writes it back to true).
    const config = getCurrentProjectConfig()
    const versionBase = getVersionBase()
    if (
      config.lastGracefulShutdown !== false ||
      config.lastVersionBase !== versionBase
    ) {
      saveCurrentProjectConfig(current => ({
        ...current,
        lastGracefulShutdown: false,
        lastVersionBase: versionBase,
      }))
    }
    const f = () => {
      if (hasConsoleBillingAccess()) {
        process.stdout.write('\n' + formatTotalCost() + '\n')
      }

      saveCurrentSessionCosts(getFpsMetrics?.())
    }
    process.on('exit', f)
    return () => {
      if (isShuttingDown()) {
        saveCurrentSessionCosts(getFpsMetrics?.())
      }
      process.off('exit', f)
    }
  }, [])
}
