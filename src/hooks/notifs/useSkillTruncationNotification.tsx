import { useEffect } from 'react'
import { useNotifications } from '../../context/notifications.js'
import { useAppState } from '../../state/appStoreContext.js'

/**
 * Subscribes to AppState.skillTruncationStats and the notification API.
 * The effect body is empty in this build.
 */
export function useSkillTruncationNotification(): void {
  const { addNotification, removeNotification } = useNotifications()
  const skillTruncationStats = useAppState(s => s.skillTruncationStats)
  useEffect(() => {}, [skillTruncationStats, addNotification, removeNotification])
}
