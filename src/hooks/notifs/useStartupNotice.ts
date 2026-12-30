import { useEffect } from 'react'
import { getIsRemoteMode } from '../../bootstrap/state.js'
import { useNotifications } from '../../context/notifications.js'
import {
  getFeatureValue_CACHED_MAY_BE_STALE,
  onGrowthBookRefresh,
} from '../../services/analytics/growthbook.js'

const STARTUP_NOTICE_KEY = 'startup-notice'

/**
 * Show the text of `tengu_startup_notice` as a warning notification, following
 * GrowthBook refreshes; an empty value takes it down. Not in remote mode.
 */
export function useStartupNotice(): void {
  const { addNotification, removeNotification } = useNotifications()

  useEffect(() => {
    if (getIsRemoteMode()) return
    let shownText = ''
    const update = () => {
      const text = getFeatureValue_CACHED_MAY_BE_STALE('tengu_startup_notice', '')
      if (text === shownText) return
      shownText = text
      if (!text) {
        removeNotification(STARTUP_NOTICE_KEY)
        return
      }
      addNotification({
        key: STARTUP_NOTICE_KEY,
        text,
        color: 'warning',
        priority: 'high',
        timeoutMs: 30000,
        fold: (_, incoming) => incoming,
      })
    }
    update()
    return onGrowthBookRefresh(update)
  }, [addNotification, removeNotification])
}
