import React from 'react'
import { AutoModeDenialsProvider } from '../context/autoModeDenials.js'
import { FpsMetricsProvider } from '../context/fpsMetrics.js'
import { KillRingProvider } from '../context/killRing.js'
import { NotificationsProvider } from '../context/notifications.js'
import { StatsProvider, type StatsStore } from '../context/stats.js'
import { AppStateProvider } from '../state/AppState.js'
import type { AppState } from '../state/AppStateStore.js'
import { onChangeAppState } from '../state/onChangeAppState.js'
import type { FpsMetrics } from '../utils/fpsTracker.js'
import { InputSelectionProvider } from './PromptInput/inputSelectionContext.js'

type Props = {
  getFpsMetrics: () => FpsMetrics | undefined
  stats?: StatsStore
  initialState: AppState
  children: React.ReactNode
}

/**
 * Top-level wrapper for interactive sessions.
 * Provides FPS metrics, stats context, and app state to the component tree.
 */
export function App({
  getFpsMetrics,
  stats,
  initialState,
  children,
}: Props): React.ReactNode {
  return (
    <FpsMetricsProvider getFpsMetrics={getFpsMetrics}>
      <StatsProvider store={stats}>
        <AppStateProvider
          initialState={initialState}
          onChangeAppState={onChangeAppState}
        >
          <NotificationsProvider>
            <AutoModeDenialsProvider>
              <KillRingProvider>
                <InputSelectionProvider>{children}</InputSelectionProvider>
              </KillRingProvider>
            </AutoModeDenialsProvider>
          </NotificationsProvider>
        </AppStateProvider>
      </StatsProvider>
    </FpsMetricsProvider>
  )
}
