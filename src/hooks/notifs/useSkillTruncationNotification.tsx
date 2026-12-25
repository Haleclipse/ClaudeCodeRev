import { useEffect } from 'react'
// Side-effect import; no visible usage.
import '../../bootstrap/state.js'
import { useNotifications } from '../../context/notifications.js'
import { useAppState } from '../../state/appStoreContext.js'

/**
 * Subscribes to AppState.skillTruncationStats and the notification API.
 * The effect body is empty.
 */
export function useSkillTruncationNotification(): void {
  const { addNotification, removeNotification } = useNotifications()
  const skillTruncationStats = useAppState(s => s.skillTruncationStats)
  useEffect(() => {}, [skillTruncationStats, addNotification, removeNotification])
}
