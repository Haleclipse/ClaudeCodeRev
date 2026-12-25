import { useEffect } from 'react'
// Side-effect import; no visible usage.
import '../../bootstrap/state.js'
import { useNotifications } from '../../context/notifications.js'
import { useAppState } from '../../state/appStoreContext.js'

/**
 * Subscribes to AppState.skillTruncationStats and the notification API.
 * In the bundle the effect body is empty.
 */
export function useSkillTruncationNotification(): void {
  const { addNotification, removeNotification } = useNotifications()
  const skillTruncationStats = useAppState(s => s.skillTruncationStats)
  useEffect(() => {
    // Gated: the body is not visible. These calls only keep the callback's
    // dependencies, which the bundle memoizes it on
    if (!!(0 as number)) {
      if (skillTruncationStats) {
        addNotification({
          key: 'skill-truncation',
          text: String(skillTruncationStats),
          priority: 'low',
        })
      } else {
        removeNotification('skill-truncation')
      }
    }
  }, [skillTruncationStats, addNotification, removeNotification])
}
