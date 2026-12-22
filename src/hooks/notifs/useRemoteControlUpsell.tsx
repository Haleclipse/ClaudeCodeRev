import * as React from 'react'
import { useEffect, useRef } from 'react'
import { getIsRemoteMode } from '../../bootstrap/state.js'
import { useNotifications } from '../../context/notifications.js'
import { Text } from '../../ink.js'
import { logEvent } from '../../services/analytics/index.js'
import {
  isRemoteControlUpsellEligible,
  recordRemoteControlUpsellSeen,
  REMOTE_CONTROL_UPSELL_IDLE_MINUTES,
} from '../../services/tips/remoteControlUpsell.js'
import { useAppState } from '../../state/appStoreContext.js'
import type { AppState } from '../../state/AppStateStore.js'

const NOTIFICATION_KEY = 'rc-idle-upsell'

/**
 * Suggest Remote Control when the session has been idle for a while since the
 * last query and the bidirectional bridge isn't on. At most once per session.
 */
export function useRemoteControlUpsell(
  lastQueryCompletionTime: number,
  isLoading: boolean,
): void {
  const { addNotification, removeNotification } = useNotifications()
  const replBridgeActive = useAppState(selectReplBridgeActive)
  const hasShownRef = useRef(false)

  useEffect(() => {
    if (
      getIsRemoteMode() ||
      lastQueryCompletionTime === 0 ||
      isLoading ||
      replBridgeActive ||
      hasShownRef.current ||
      !isRemoteControlUpsellEligible()
    ) {
      return
    }
    const idleMs = Date.now() - lastQueryCompletionTime
    const remainingMs = REMOTE_CONTROL_UPSELL_IDLE_MINUTES * 60_000 - idleMs
    const timer = setTimeout(
      showUpsell,
      Math.max(0, remainingMs),
      lastQueryCompletionTime,
      addNotification,
      hasShownRef,
    )
    return () => {
      clearTimeout(timer)
      removeNotification(NOTIFICATION_KEY)
    }
  }, [
    lastQueryCompletionTime,
    isLoading,
    replBridgeActive,
    addNotification,
    removeNotification,
  ])
}

function showUpsell(
  lastQueryCompletionTime: number,
  addNotification: ReturnType<typeof useNotifications>['addNotification'],
  hasShownRef: React.RefObject<boolean>,
): void {
  if (hasShownRef.current || !isRemoteControlUpsellEligible()) return
  hasShownRef.current = true
  recordRemoteControlUpsellSeen()
  addNotification({
    key: NOTIFICATION_KEY,
    jsx: (
      <>
        <Text dimColor>control this session from your phone · </Text>
        <Text color="suggestion">/remote-control</Text>
      </>
    ),
    priority: 'medium',
    timeoutMs: 2147483647,
  })
  logEvent('tengu_rc_upsell_notification_shown', {
    idleMinutes: Math.round((Date.now() - lastQueryCompletionTime) / 60_000),
  })
}

function selectReplBridgeActive(s: AppState): boolean {
  return s.replBridgeEnabled && !s.replBridgeOutboundOnly
}
