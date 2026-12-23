import * as React from 'react'
import { useEffect, useRef } from 'react'
import { getIsRemoteMode } from '../../bootstrap/state.js'
import { useNotifications } from '../../context/notifications.js'
import { Text } from '../../ink.js'
import { logEvent } from '../../services/analytics/index.js'
import {
  isPushNotifUpsellEligible,
  isRemoteControlUpsellEligible,
  recordPushNotifUpsellSeen,
  recordRemoteControlUpsellSeen,
  REMOTE_CONTROL_UPSELL_IDLE_MINUTES,
} from '../../services/tips/remoteControlUpsell.js'
import { useAppState } from '../../state/appStoreContext.js'

const NOTIFICATION_KEY = 'rc-idle-upsell'
const PUSH_NOTIFICATION_KEY = 'push-idle-upsell'

/**
 * When the session has been idle for a while since the last query, suggest
 * Remote Control (if the bidirectional bridge isn't on) or else push
 * notifications. At most once per session.
 */
export function useIdleUpsellNotification(
  lastQueryCompletionTime: number,
  isLoading: boolean,
): void {
  'use no memo'

  const { addNotification, removeNotification } = useNotifications()
  const replBridgeActive = useAppState(
    s => s.replBridgeEnabled && !s.replBridgeOutboundOnly,
  )
  const replBridgeActiveRef = useRef(replBridgeActive)
  replBridgeActiveRef.current = replBridgeActive
  const hasShownRef = useRef(false)

  useEffect(() => {
    if (
      getIsRemoteMode() ||
      lastQueryCompletionTime === 0 ||
      isLoading ||
      hasShownRef.current
    ) {
      return
    }
    // Which suggestion to show is decided when the timer starts
    const upsell =
      !replBridgeActiveRef.current && isRemoteControlUpsellEligible()
        ? 'rc'
        : isPushNotifUpsellEligible()
          ? 'push'
          : null
    if (upsell === null) return
    const idleMs = Date.now() - lastQueryCompletionTime
    const remainingMs = REMOTE_CONTROL_UPSELL_IDLE_MINUTES * 60_000 - idleMs
    const timer = setTimeout(
      (
        completionTime,
        notify: typeof addNotification,
        shownRef: typeof hasShownRef,
        bridgeActiveRef: typeof replBridgeActiveRef,
        kind: typeof upsell,
      ) => {
        if (shownRef.current) return
        const idleMinutes = Math.round((Date.now() - completionTime) / 60_000)
        if (kind === 'rc') {
          if (bridgeActiveRef.current || !isRemoteControlUpsellEligible()) return
          shownRef.current = true
          recordRemoteControlUpsellSeen()
          notify({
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
          logEvent('tengu_rc_upsell_notification_shown', { idleMinutes })
        } else {
          if (!isPushNotifUpsellEligible()) return
          shownRef.current = true
          recordPushNotifUpsellSeen()
          notify({
            key: PUSH_NOTIFICATION_KEY,
            jsx: (
              <>
                <Text dimColor>
                  get pinged when Claude finishes · enable push notifications
                  in{' '}
                </Text>
                <Text color="suggestion">/config</Text>
              </>
            ),
            priority: 'medium',
            timeoutMs: 2147483647,
          })
          logEvent('tengu_push_notif_upsell_notification_shown', {
            idleMinutes,
          })
        }
      },
      Math.max(0, remainingMs),
      lastQueryCompletionTime,
      addNotification,
      hasShownRef,
      replBridgeActiveRef,
      upsell,
    )
    return () => {
      clearTimeout(timer)
      removeNotification(NOTIFICATION_KEY)
      removeNotification(PUSH_NOTIFICATION_KEY)
    }
  }, [lastQueryCompletionTime, isLoading, addNotification, removeNotification])
}
