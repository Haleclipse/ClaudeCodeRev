import { useEffect, useRef } from 'react'
import { getIsRemoteMode } from '../../bootstrap/state.js'
import { useNotifications } from '../../context/notifications.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { logError } from '../../utils/log.js'
import {
  STARTUP_NOTIFICATIONS,
  type StartupNotification,
} from './startupNotifications.js'

/**
 * Fires the startup notifications once on mount, skipped in remote mode.
 *
 * Each compute runs at most once (notifications already at maxImpressions are
 * skipped), in parallel; one that rejects is logged and does not affect the
 * others. Impressions of capped notifications are counted in
 * `seenNotifications` once all of them have settled.
 */
export function useStartupNotifications(
  notifications: readonly StartupNotification[] = STARTUP_NOTIFICATIONS,
): void {
  const { addNotification } = useNotifications()
  const hasRunRef = useRef(false)

  useEffect(() => {
    if (getIsRemoteMode() || hasRunRef.current) return
    hasRunRef.current = true

    const seen = getGlobalConfig().seenNotifications ?? {}
    const shown: string[] = []
    void Promise.allSettled(
      notifications.map(async notification => {
        if (
          notification.maxImpressions !== undefined &&
          (seen[notification.id] ?? 0) >= notification.maxImpressions
        ) {
          return
        }
        const result = await notification.compute()
        if (!result || (Array.isArray(result) && result.length === 0)) return
        for (const n of Array.isArray(result) ? result : [result]) {
          addNotification(n)
        }
        notification.onShown?.()
        if (notification.maxImpressions !== undefined) {
          shown.push(notification.id)
        }
      }),
    ).then(results => {
      for (const settled of results) {
        if (settled.status === 'rejected') logError(settled.reason)
      }
      if (shown.length === 0) return
      saveGlobalConfig(current => {
        const seenNotifications = { ...(current.seenNotifications ?? {}) }
        for (const id of shown) {
          seenNotifications[id] = (seenNotifications[id] ?? 0) + 1
        }
        return { ...current, seenNotifications }
      })
    })
  }, [addNotification, notifications])
}
