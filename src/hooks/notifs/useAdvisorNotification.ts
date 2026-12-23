import { useEffect, useRef } from 'react'
import { getIsRemoteMode } from 'src/bootstrap/state.js'
import { useNotifications } from 'src/context/notifications.js'
import { useMainLoopModel } from 'src/hooks/useMainLoopModel.js'
import { useAppState } from 'src/state/appStoreContext.js'
import { isAdvisorEnabled, modelSupportsAdvisor } from 'src/utils/advisor.js'

/**
 * Tell the user once that the advisor is active on the current main model;
 * turning the advisor off re-arms the notice.
 */
export function useAdvisorNotification(): void {
  const { addNotification } = useNotifications()
  const advisorModel = useAppState(s => s.advisorModel)
  const mainLoopModel = useMainLoopModel()
  const notifiedRef = useRef(false)

  useEffect(() => {
    if (getIsRemoteMode() || !isAdvisorEnabled()) return
    if (!advisorModel) {
      notifiedRef.current = false
      return
    }
    if (!modelSupportsAdvisor(mainLoopModel) || notifiedRef.current) return
    notifiedRef.current = true
    addNotification({
      key: 'advisor-experimental',
      text: 'Advisor Tool (experimental) is on and may use more tokens · /advisor',
      priority: 'medium',
    })
  }, [advisorModel, mainLoopModel, addNotification])
}
